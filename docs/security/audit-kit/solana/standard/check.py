"""Offline report consistency check. Evidence and reviewer identity need independent review."""
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def require(condition, message):
    if not condition:
        raise ValueError(message)


def present(value):
    return isinstance(value, str) and bool(value.strip())


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, f"duplicate field {key}")
        result[key] = value
    return result


def catalogue(raw):
    data = json.loads(raw, object_pairs_hook=unique)
    rows = data["requirements"]
    require(data["version"] == "1.0.0", "unsupported version")
    require([r["id"] for r in rows] == [f"SOL-{i:03}" for i in range(1, 19)],
            "expected ordered SOL-001 through SOL-018")
    for row in rows:
        require(all(present(row[k]) for k in ("name", "property", "applies")), row["id"])
    return hashlib.sha256(raw).hexdigest()


def assess(raw, report, build, revision):
    require(report["catalogue_sha256"] == catalogue(raw), "catalogue drift")
    require(present(build) and report["build"] == build, "wrong build")
    require(re.fullmatch("[0-9a-f]{40}", revision) and report["revision"] == revision,
            "wrong revision")
    rows = report["rows"]
    require(sorted(r["id"] for r in rows) == [f"SOL-{i:03}" for i in range(1, 19)],
            "missing, duplicate or unknown requirement")
    groups = {key: [] for key in ("failed", "unverified", "verified", "excluded")}
    for row in rows:
        key = row["id"]
        require(present(row["owner"]) and present(row["reason"]), key)
        scope = row["scope"]
        require(scope in ("applicable", "pending", "excluded"), key)
        results = []
        for channel in ("review", "test"):
            item = row[channel]
            state = item["result"]
            require(state in ("pass", "fail", "unknown"), key)
            if state != "unknown":
                require(item["revision"] == revision and present(item["proof"]), key)
            results.append(state)
        if scope == "excluded":
            require(results == ["unknown", "unknown"] and present(row["approval"])
                    and row["approval_revision"] == revision, key)
            verdict = "excluded"
        elif "fail" in results:
            verdict = "failed"
        elif scope == "applicable" and results == ["pass", "pass"]:
            verdict = "verified"
        else:
            verdict = "unverified"
        groups[verdict].append(key)
    return groups


def main(args):
    raw = (ROOT / "catalogue.json").read_bytes()
    if not args:
        print("Catalogue only", catalogue(raw))
        return 0
    require(len(args) == 3, "expected REPORT BUILD REVISION")
    report = json.loads(Path(args[0]).read_bytes(), object_pairs_hook=unique)
    groups = assess(raw, report, *args[1:])
    for state, ids in groups.items():
        print(state, len(ids), *ids)
    return 1 if groups["failed"] or groups["unverified"] else 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (ValueError, KeyError, TypeError, OSError) as error:
        sys.exit(f"Invalid assurance input: {error}")
