"""Worked cases for the D1 oracle adapter. Run: python -I oracle/test_adapter.py TZDIR TZSHA"""

import importlib.util
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("calendar_oracle", os.path.join(HERE, "oracle.py"))
oracle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oracle)

with open(os.path.join(HERE, "adapter_cases.json"), encoding="utf-8") as handle:
    CASES = json.load(handle)


class AdapterCases(unittest.TestCase):
    def test_cases(self):
        for case in CASES:
            with self.subTest(case["vector"]["id"]):
                for engine in (oracle.Dateutil, oracle.RecurringIcalEvents):
                    result = oracle.expand(case["vector"], engine)
                    self.assertEqual(result["instances"], case["expect"], engine.name)
                    self.assertEqual(sorted(set(result["notes"])), case["normalised"], engine.name)

    def test_raw_engines_shift_instead_of_skip(self):
        vector = CASES[0]["vector"]
        tz = oracle.zone(vector["zone"])
        for engine in (oracle.Dateutil, oracle.RecurringIcalEvents):
            raw = [oracle.local_text(v) for v in engine(vector, tz).expand(vector["rrule"])]
            self.assertIn("20270314T023000", raw, engine.name)

    def test_resolve(self):
        gap = oracle.resolve({"zone": "America/Chicago", "local": "20270314T023000"})
        self.assertEqual(gap, {"class": "gap", "offsets": [], "utc": "20270314T083000Z", "utcOffset": -21600})
        overlap = oracle.resolve({"zone": "America/Chicago", "local": "20271107T013000"})
        self.assertEqual(overlap, {"class": "overlap", "offsets": [-18000, -21600], "utc": "20271107T063000Z", "utcOffset": -18000})

    def test_bundled_tzdata_is_blocked(self):
        with self.assertRaises(ModuleNotFoundError):
            import tzdata  # noqa: F401


if __name__ == "__main__":
    oracle.configure(sys.argv[1], sys.argv[2])
    unittest.main(argv=sys.argv[:1], verbosity=1)
