"""Verify the result emitted by production-soak.py for a stable release."""

from datetime import datetime, timedelta
import json
import math
from pathlib import Path
import sys


def verify(result):
    if not isinstance(result, dict) or result.get("status") != "passed":
        raise ValueError("soak did not finish successfully")
    hours = result.get("requestedHours")
    if type(hours) not in (int, float) or not math.isfinite(hours) or hours < 24:
        raise ValueError("soak must request at least 24 hours")
    cycles = result.get("cycles")
    if type(cycles) is not int or cycles < 1:
        raise ValueError("soak did not complete a cycle")
    start, end = (datetime.fromisoformat(result[key]) for key in ("startedAt", "finishedAt"))
    if start.tzinfo is None or end.tzinfo is None or end - start < timedelta(hours=24):
        raise ValueError("soak must record at least 24 elapsed hours")


if __name__ == "__main__":
    try:
        verify(json.loads(Path(sys.argv[1]).read_text()))
    except (OSError, ValueError, TypeError, KeyError, OverflowError) as error:
        sys.exit(f"Invalid soak evidence: {error}")
