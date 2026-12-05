"""Compute the registered 3 × 3 decision from audited, unblinded evidence."""
import argparse
import json
from pathlib import Path
from statistics import median


def score(rows):
    groups = {arm: [] for arm in "ABC"}
    mutants = json.loads(Path(__file__).with_name("mutants.json").read_text())
    if len(rows) != 9 or len({r["id"] for r in rows}) != 9:
        raise ValueError("Nine distinct submissions are required")
    for row in rows:
        if row["exposure_check"] != "valid":
            raise ValueError(f"Invalid exposure for {row['id']}")
        if row["status"] == "graded":
            values = list(row["mutants"].values())
            if row["mutants"].keys() != mutants.keys() or any(type(v) is not bool for v in values):
                raise ValueError("Expected one verdict per registered mutant")
            points = (row["readability"], row["independence"])
            if any(type(v) is not int or v not in (0, 1) for v in points):
                raise ValueError("Expected two binary judge scores")
            total = sum(values) + sum(points)
        elif row["status"] in {"compile_failure", "baseline_failure", "no_submitted_tests"}:
            total = 0
        else:
            raise ValueError(f"Unresolved probe outcome for {row['id']}")
        groups[row["condition"]].append((row["replicate"], total))
    for arm, scores in groups.items():
        if sorted(n for n, _ in scores) != [1, 2, 3]:
            raise ValueError(f"Expected three replicates for {arm}")
    totals = {arm: [v for _, v in sorted(scores)] for arm, scores in groups.items()}
    medians = {arm: median(values) for arm, values in totals.items()}
    selected = "C"
    for arm in ("B", "A"):
        if medians[arm] >= medians[selected] + 2:
            selected = arm
    return {"scores": totals, "medians": medians, "selected": selected}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path)
    rows = json.loads(parser.parse_args().results.read_text())["submissions"]
    print(json.dumps(score(rows), indent=2))
