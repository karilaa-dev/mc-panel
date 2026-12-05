import hashlib
from io import BytesIO
from pathlib import Path
import runpy
import tarfile
import tempfile
import unittest

from verify_soak import verify

stage_candidate = runpy.run_path(str(Path(__file__).with_name("production-soak.py")))["stage_candidate"]


class SoakEvidenceTests(unittest.TestCase):
    passed = {
        "status": "passed", "requestedHours": 24.0, "cycles": 3,
        "startedAt": "2026-09-05T09:01:02.345678+00:00",
        "finishedAt": "2026-09-06T09:01:02.345678+00:00",
    }

    def test_release_requires_the_archive_the_soak_executed(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            archive = root / "candidate-input.tar.gz"
            with tarfile.open(archive, "w:gz") as package:
                for name, content, mode in (("./McPanel.Api", b"binary", 0o755), ("./wwwroot/index.html", b"web", 0o644)):
                    entry = tarfile.TarInfo(name)
                    entry.size, entry.mode = len(content), mode
                    package.addfile(entry, BytesIO(content))
            sha = stage_candidate(archive, root)
            self.assertEqual(sha, hashlib.sha256(archive.read_bytes()).hexdigest())
            self.assertEqual((root / "installation/McPanel.Api").read_bytes(), b"binary")
            self.assertTrue((root / "installation/McPanel.Api").stat().st_mode & 0o100)
            self.assertEqual((root / "installation/wwwroot/index.html").read_bytes(), b"web")
            other = root / "other-platform.tar.gz"
            other.write_bytes(b"a different release")
            verify(self.passed | {"archiveSha256": sha}, [other, archive])
            with self.assertRaisesRegex(ValueError, "does not match"):
                verify(self.passed | {"archiveSha256": sha}, [other])
            with self.assertRaisesRegex(ValueError, "does not match"):
                verify(self.passed, [archive])

    def test_candidate_stage_accepts_only_local_regular_files_and_directories(self):
        for name, kind in (("../outside", tarfile.REGTYPE), ("dir/link", tarfile.SYMTYPE)):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                archive = root / "input.tar.gz"
                with tarfile.open(archive, "w:gz") as package:
                    entry = tarfile.TarInfo(name)
                    entry.type = kind
                    package.addfile(entry)
                with self.assertRaises(ValueError):
                    stage_candidate(archive, root)
                self.assertFalse((root / "outside").exists())

    def test_incomplete_runs(self):
        for invalid in (
            {"status": "running"}, {"status": "failed"}, {"requestedHours": 0.1},
            {"requestedHours": float("nan")}, {"cycles": 0}, {"cycles": True},
            {"finishedAt": "2026-09-06T09:01:02.345677+00:00"},
            {"finishedAt": "2026-09-06T09:01:02.345678"},
        ):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "successfully|hours|cycle"):
                verify(self.passed | invalid, [])
