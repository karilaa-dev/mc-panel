#!/usr/bin/env bash
# Run from a clone with the baseline in history and .NET SDK 10 available.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
cd "$root"
audit=audit/ablation
git fetch "$audit/conditions.bundle" 'refs/mcpanel-eval/*:refs/mcpanel-eval/*'
python3 - <<'PY'
import hashlib
import json
import subprocess
from pathlib import Path

for arm, expected in json.loads(Path("audit/ablation/conditions.json").read_text()).items():
    ref = f"refs/mcpanel-eval/{arm}"
    tree = subprocess.check_output(["git", "rev-parse", ref + "^{tree}"]).decode().strip()
    entries = subprocess.check_output(["git", "ls-tree", "-r", ref]).splitlines()
    digest = hashlib.sha256(b"\n".join(e for e in entries if not e.endswith(b".md"))).hexdigest()
    if tree != expected["tree"] or digest != expected["non_text_tree_sha256"]:
        raise SystemExit(f"Treatment {arm} differs from the registered snapshot")
PY
scratch=$(mktemp -d)
echo "Replay evidence in $scratch"
unzip -q "$audit/evidence.zip" 'inputs/*' -d "$scratch"
python3 "$audit/probe.py" "$scratch/inputs" "$scratch/probes"
python3 - "$scratch/probes/results.json" <<'PY'
import json
import sys
from pathlib import Path

record = json.loads(Path("audit/ablation/results.json").read_text())
actual = json.loads(Path(sys.argv[1]).read_text())["candidates"]
if set(actual) != {s["id"] for s in record["submissions"]}:
    raise SystemExit("Candidate IDs differ")
for submission in record["submissions"]:
    candidate = actual[submission["id"]]
    mutants = {key: any(f["assertion"] for f in run["failures"])
               for key, run in candidate["runs"].items() if key != "baseline"}
    if (candidate["status"] != submission["status"] or mutants != submission["mutants"]
            or candidate["submission_sha256"] != submission["source_sha256"]
            or candidate["runs"]["baseline"]["passed"] != submission["baseline_passed"]):
        raise SystemExit(f"Probe mismatch for {submission['id']}")
PY
python3 "$audit/score.py" "$audit/results.json"
