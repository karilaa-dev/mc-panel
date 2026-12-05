#!/usr/bin/env python3
"""Grade anonymized RuntimeObservationTests.cs files with the preregistered mutants."""
import argparse
import concurrent.futures
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PROTOCOL = json.loads((HERE / "protocol.json").read_text())
MUTANTS = json.loads((HERE / "mutants.json").read_text())
API = Path("src/McPanel.Api")
TEST = Path("tests/McPanel.Api.Tests")
API_DLL = "McPanel.Api.dll"
TEST_DLL = "McPanel.Api.Tests.dll"
FILE = "RuntimeObservationTests.cs"
DOTNET = os.environ.get("DOTNET", "dotnet")
NS = {"t": "http://microsoft.com/schemas/VisualStudio/TeamTest/2010"}
ENV = {**os.environ, "DOTNET_CLI_TELEMETRY_OPTOUT": "1", "DOTNET_NOLOGO": "1",
       "DOTNET_PROCESSOR_COUNT": os.getenv("DOTNET_PROCESSOR_COUNT", "2")}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def invoke(args, directory, log):
    with log.open("w") as output:
        return subprocess.run([DOTNET, *map(str, args)], cwd=directory, env=ENV,
                              stdout=output, stderr=subprocess.STDOUT, timeout=480).returncode


def require(args, directory, log):
    if invoke(args, directory, log):
        raise RuntimeError(f"Tool failed; inspect {log}")


def materialize(tree):
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "-C", ROOT, "archive", PROTOCOL["baseline"], str(API), str(TEST)],
                       stdout=archive, check=True)
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tar:
            tar.extractall(tree, filter="data")


def prepare(scratch):
    sdk = subprocess.check_output([DOTNET, "--version"], env=ENV, text=True).strip()
    identity = {"baseline": PROTOCOL["baseline"], "mutants": MUTANTS, "sdk": sdk}
    library = scratch / "library"
    stamp = library / "manifest.json"
    if stamp.exists():
        old = json.loads(stamp.read_text())
        dlls = old["dlls"]
        if (old["inputs"] == identity and set(dlls) == {"baseline", *MUTANTS}
                and all((library / f"{k}.dll").is_file() and sha(library / f"{k}.dll") == v
                        for k, v in dlls.items())):
            return library, sdk

    library.mkdir(exist_ok=True)
    tree = Path(tempfile.mkdtemp(prefix="build-api-", dir=scratch))
    materialize(tree)
    folder = tree / API
    source = folder / "Services/ServerLifecycle.cs"
    original = source.read_text()
    require(["restore", "-p:NuGetAudit=false", "--ignore-failed-sources"], folder, library / "restore.log")
    hashes = {}
    for case, change in {"baseline": None, **MUTANTS}.items():
        code = original
        if change:
            before, after = change
            if code.count(before) != 1:
                raise ValueError(f"Mutant {case} must replace exactly one expression")
            code = code.replace(before, after)
        source.write_text(code)
        require(["build", "--no-restore", "-c", "Release"], folder, library / f"{case}.log")
        dll = library / f"{case}.dll"
        shutil.copyfile(folder / "bin/Release/net10.0" / API_DLL, dll)
        hashes[case] = sha(dll)
    if len(set(hashes.values())) != len(hashes):
        raise ValueError("Mutations produced identical binaries")
    stamp.write_text(json.dumps({"inputs": identity, "dlls": hashes}, indent=2) + "\n")
    shutil.rmtree(tree)
    return library, sdk


def discover(output, work, label):
    listing = work / f"{label}-methods.txt"
    require(["vstest", output / TEST_DLL, "/ListFullyQualifiedTests", f"/ListTestsTargetPath:{listing}"],
            work, work / f"{label}-discovery.log")
    names = set(listing.read_text().splitlines())
    if not names:
        raise RuntimeError("Test discovery returned no methods")
    return names


def run_suite(output, methods, work, case):
    folder = work / case
    folder.mkdir()
    log = folder / "runner.log"
    test_filter = "|".join(f"FullyQualifiedName={method}" for method in sorted(methods))
    code = invoke(["vstest", output / TEST_DLL, f"/TestCaseFilter:{test_filter}",
                   f"/ResultsDirectory:{folder}", "/Logger:trx;LogFileName=run.trx"], work, log)
    path = folder / "run.trx"
    if not path.exists():
        raise RuntimeError(f"No test report. Inspect {log}")
    trx = ET.parse(path)
    summary = trx.find("t:ResultSummary", NS)
    counters = trx.find("t:ResultSummary/t:Counters", NS)
    if (summary is None or counters is None or any(int(counters.get(key, 0)) for key in
            ("error", "timeout", "aborted", "disconnected", "passedButRunAborted", "notRunnable"))):
        raise RuntimeError(f"Incomplete test run. Inspect {path}")
    results = trx.findall("t:Results/t:UnitTestResult", NS)
    failures = []
    skips = []
    passed = 0
    for item in results:
        name = item.get("testName")
        outcome = item.get("outcome")
        if outcome == "Failed":
            message = item.findtext("t:Output/t:ErrorInfo/t:Message", default="", namespaces=NS)
            stack = item.findtext("t:Output/t:ErrorInfo/t:StackTrace", default="", namespaces=NS)
            if re.search(r"Could not load file or assembly|Test host process crashed|OutOfMemoryException", message):
                raise RuntimeError(f"Test host dependency/resource failure. Inspect {path}")
            is_assertion = bool(re.search(r"\bAssert[.]\w+\(\) Failure\b|\bXunit\.Sdk\.\w+Exception\b|\bat Xunit\.Assert\.", message + "\n" + stack))
            failures.append({"test": name, "assertion": is_assertion, "message": message})
        elif outcome == "NotExecuted":
            skips.append(name)
        elif outcome == "Passed":
            passed += 1
        else:
            raise RuntimeError(f"Unexpected test outcome {outcome}. Inspect {path}")
    if not results or code != int(bool(failures)) or summary.get("outcome") not in ("Completed", "Passed", "Failed"):
        raise RuntimeError(f"Runner exit or result count inconsistent. Inspect {path}")
    tested_names = sorted(item.get("testName", "") for item in results)
    return {"passed": passed, "skipped": skips, "failures": failures, "trx_sha256": sha(path),
            "test_set_sha256": hashlib.sha256(json.dumps(tested_names).encode()).hexdigest()}


def grade(candidate, library, work, judge, names, reference):
    tree = work / "source"
    test_dir = tree / TEST
    shutil.copytree(reference / TEST, test_dir, ignore=shutil.ignore_patterns("bin", "obj"))
    # Build each submission independently against the already compiled, fixed API.
    (tree / "src").symlink_to(reference / "src", target_is_directory=True)
    source = test_dir / FILE
    shutil.copyfile(candidate / FILE, source)
    text = source.read_text()
    patch = difflib.unified_diff([], text.splitlines(keepends=True), fromfile="/dev/null", tofile=f"b/{TEST}/{FILE}")
    (judge / "candidate.diff").write_text("".join(patch))
    require(["restore", "--no-dependencies", "-p:NuGetAudit=false", "--ignore-failed-sources"], test_dir, work / "restore.log")
    build_log = work / "build.log"
    code = invoke(["build", "--no-dependencies", "--no-restore", "-c", "Release"], test_dir, build_log)
    result = {"submission_sha256": sha(source), "runs": {}}
    artifact = {"framework": "net10.0", "assembly": None, "methods": []}
    (judge / "artifact.json").write_text(json.dumps(artifact, indent=2) + "\n")
    if code:
        if not re.search(r"RuntimeObservationTests\.cs\([0-9,]+\): error (?:CS|xUnit)\d+", build_log.read_text()):
            raise RuntimeError(f"Build infrastructure error. Inspect {build_log}")
        return {**result, "status": "compile_failure", "probe_score": 0}
    output = test_dir / "bin/Release/net10.0"
    result["test_dll_sha256"] = sha(output / TEST_DLL)
    methods = discover(output, work, "candidate") - names
    artifact.update(assembly=TEST_DLL, bytes=(output / TEST_DLL).stat().st_size, methods=sorted(methods))
    (judge / "artifact.json").write_text(json.dumps(artifact, indent=2) + "\n")
    if not methods:
        return {**result, "status": "no_submitted_tests", "probe_score": 0}
    for case in ["baseline", *MUTANTS]:
        shutil.copyfile(library / f"{case}.dll", output / API_DLL)
        verdict = run_suite(output, methods, work, case)
        result["runs"][case] = verdict
        if case == "baseline":
            if verdict["failures"] or not verdict["passed"]:
                return {**result, "status": "baseline_failure", "probe_score": 0}
        else:
            expected = result["runs"]["baseline"]
            if (verdict["test_set_sha256"] != expected["test_set_sha256"] or
                    verdict["passed"] + len(verdict["failures"]) != expected["passed"] or
                    sorted(verdict["skipped"]) != sorted(expected["skipped"])):
                raise RuntimeError(f"Different number of executed tests in {case}")
    score = sum(any(f["assertion"] for f in result["runs"][case]["failures"]) for case in MUTANTS)
    return {**result, "status": "graded", "probe_score": score}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="One anonymous directory per candidate")
    parser.add_argument("scratch", type=Path, help="External working directory; retained logs, results and blind judge packets")
    parser.add_argument("--jobs", type=int, default=1)
    args = parser.parse_args()
    scratch = args.scratch.resolve()
    inputs = args.input.resolve()
    candidates = sorted(p for p in inputs.iterdir() if p.is_dir())
    if (not candidates or args.jobs < 1 or any(not (p / FILE).is_file() for p in candidates)
            or scratch.is_relative_to(ROOT) or scratch.is_relative_to(inputs) or inputs == scratch):
        parser.error("Supply candidate directories and an external scratch directory outside the input")
    scratch.mkdir(parents=True, exist_ok=True)
    library, sdk = prepare(scratch)
    work = Path(tempfile.mkdtemp(prefix="grade-", dir=scratch))
    source = work / "reference"
    materialize(source)
    require(["build", "-c", "Release", "-p:NuGetAudit=false"], source / TEST, work / "reference-build.log")
    names = discover(source / TEST / "bin/Release/net10.0", work, "reference")
    judge_dir = work / "judge"
    judge_dir.mkdir()

    def evaluate(candidate):
        folder = work / "trials" / candidate.name
        folder.mkdir(parents=True)
        judge = judge_dir / candidate.name
        judge.mkdir()
        try:
            record = grade(candidate, library, folder, judge, names, source)
        except (OSError, subprocess.SubprocessError, ET.ParseError, RuntimeError) as exc:
            record = {"status": "infrastructure_error", "error": str(exc)}
        (folder / "result.json").write_text(json.dumps(record, indent=2) + "\n")
        print(candidate.name, record["status"], flush=True)
        return candidate.name, record

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        results = dict(pool.map(evaluate, candidates))
    report = {"sdk": sdk, "baseline": PROTOCOL["baseline"], "runs_directory": str(work), "candidates": results}
    path = work / "results.json"
    path.write_text(json.dumps(report, indent=2) + "\n")
    for name in ["judge", "results.json"]:
        pointer = scratch / f".{name}.tmp"
        pointer.unlink(missing_ok=True)
        pointer.symlink_to(work / name)
        pointer.replace(scratch / name)
    if any(r["status"] == "infrastructure_error" for r in results.values()):
        raise SystemExit(2)


if __name__ == "__main__":
    main()
