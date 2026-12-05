"""Verify the result emitted by production-soak.py for a stable release."""

from datetime import datetime, timedelta
import hashlib
import json
import math
from pathlib import Path
import sys


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify(result, archives):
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
    if result.get("archiveSha256") not in {sha256_file(archive) for archive in archives}:
        raise ValueError("soaked archive does not match a candidate for publication")


if __name__ == "__main__":
    try:
        verify(json.loads(Path(sys.argv[1]).read_text()), [Path(name) for name in sys.argv[2:]])
    except (OSError, ValueError, TypeError, KeyError, OverflowError) as error:
        sys.exit(f"Invalid soak evidence: {error}")
