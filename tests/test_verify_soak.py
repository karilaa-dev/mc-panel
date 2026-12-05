import unittest

from verify_soak import verify


class SoakEvidenceTests(unittest.TestCase):
    passed = {
        "status": "passed", "requestedHours": 24.0, "cycles": 3,
        "startedAt": "2026-09-05T09:01:02.345678+00:00",
        "finishedAt": "2026-09-06T09:01:02.345678+00:00",
    }

    def test_full_run(self):
        verify(self.passed)

    def test_incomplete_runs(self):
        for invalid in (
            {"status": "running"}, {"status": "failed"}, {"requestedHours": 0.1},
            {"requestedHours": float("nan")}, {"cycles": 0}, {"cycles": True},
            {"finishedAt": "2026-09-06T09:01:02.345677+00:00"},
            {"finishedAt": "2026-09-06T09:01:02.345678"},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                verify(self.passed | invalid)
