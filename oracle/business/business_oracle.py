"""numpy busday oracle for @chiselkit/calendar business-day math (an external test process only).

Reads JSONL cases and writes one JSONL answer per case, in order:
- {"op": "offset", "weekmask": "1111100", "holidays": [...], "date": "YYYY-MM-DD", "days": n}
  -> spreadsheet WORKDAY semantics through numpy.busday_offset: the start date is never counted, so a
     forward move rolls a non-business start backward first and a backward move rolls it forward
     (days 0 returns the date unchanged).
- {"op": "count", ..., "from": d0, "to": d1, "inclusive": bool}
  -> numpy.busday_count over [from, to) (negative when to < from); inclusive counts [from, to] like
     NETWORKDAYS (negative: minus the inclusive count of [to, from]).
Run: uv run --project oracle/business --frozen python -I oracle/business/business_oracle.py IN OUT
"""
import json
import sys
from datetime import date, timedelta

import numpy as np

ONE = timedelta(days=1)


def calendar(case):
    return np.busdaycalendar(weekmask=case["weekmask"], holidays=case["holidays"])


def offset(case):
    n = case["days"]
    if n == 0:
        return case["date"]
    roll = "backward" if n > 0 else "forward"
    return str(np.busday_offset(case["date"], n, roll=roll, busdaycal=calendar(case)))


def count(case):
    cal = calendar(case)
    a = date.fromisoformat(case["from"])
    b = date.fromisoformat(case["to"])
    if not case.get("inclusive"):
        return int(np.busday_count(a.isoformat(), b.isoformat(), busdaycal=cal))
    if a <= b:
        return int(np.busday_count(a.isoformat(), (b + ONE).isoformat(), busdaycal=cal))
    return -int(np.busday_count(b.isoformat(), (a + ONE).isoformat(), busdaycal=cal))


def self_test():
    us = {"weekmask": "1111100", "holidays": ["2026-12-25", "2027-01-01"]}
    assert offset({**us, "date": "2026-12-18", "days": 10}) == "2027-01-05"
    assert offset({**us, "date": "2026-12-26", "days": 1}) == "2026-12-28"
    assert offset({**us, "date": "2026-12-26", "days": -1}) == "2026-12-24"
    assert count({**us, "from": "2026-12-18", "to": "2027-01-05"}) == 10
    assert count({**us, "from": "2026-12-18", "to": "2027-01-05", "inclusive": True}) == 11
    assert count({**us, "from": "2027-01-05", "to": "2026-12-18", "inclusive": True}) == -11


def main(src, dst):
    self_test()
    out = []
    with open(src, encoding="utf-8") as f:
        for line in f:
            case = json.loads(line)
            value = offset(case) if case["op"] == "offset" else count(case)
            out.append(json.dumps({"id": case["id"], "value": value}, separators=(",", ":")))
    with open(dst, "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
