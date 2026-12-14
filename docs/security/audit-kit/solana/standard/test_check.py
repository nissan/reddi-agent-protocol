import json
import unittest
from check import ROOT, assess, catalogue

RAW = (ROOT / "catalogue.json").read_bytes()
REV = "a" * 40


class Reports(unittest.TestCase):
    def setUp(self):
        self.report = dict(build="fixture", revision=REV, catalogue_sha256=catalogue(RAW), rows=[
            dict(id=r["id"], owner="team", reason="fixture", scope="applicable",
                 review=dict(result="pass", proof="review.md", revision=REV),
                 test=dict(result="pass", proof="results.xml", revision=REV))
            for r in json.loads(RAW)["requirements"]])
        self.row = self.report["rows"][0]

    def check(self):
        return assess(RAW, self.report, "fixture", REV)

    def test_results(self):
        self.assertEqual(len(self.check()["verified"]), 18)
        self.row["test"]["result"] = "unknown"
        self.assertEqual(self.check()["unverified"], ["SOL-001"])
        self.row["review"]["result"] = "fail"
        self.assertEqual(self.check()["failed"], ["SOL-001"])

    def test_exclusion(self):
        self.row.update(scope="excluded", review=dict(result="unknown"), test=dict(result="unknown"))
        self.assertRaises(KeyError, self.check)
        self.row.update(approval="review record", approval_revision=REV)
        self.assertEqual(self.check()["excluded"], ["SOL-001"])
        self.row["reason"] = " "
        self.assertRaises(ValueError, self.check)

    def test_invalid(self):
        self.row["review"]["revision"] = "b" * 40
        self.assertRaises(ValueError, self.check)
        self.row["review"]["revision"] = REV
        self.assertRaises(ValueError, assess, RAW+b" ", self.report, "fixture", REV)
        self.row["id"] = "SOL-002"
        self.assertRaises(ValueError, self.check)
        self.report["rows"].pop()
        self.assertRaises(ValueError, self.check)

    def test_catalogue(self):
        self.assertRaises(ValueError, catalogue, RAW.replace(b"SOL-001", b"SOL-002"))
