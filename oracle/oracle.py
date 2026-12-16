"""Differential oracle for @chiselkit/calendar.

External test tooling only. It runs python-dateutil and recurring-ical-events (LGPL) as
separate processes against TZif files compiled by zic from the pinned tzdb release, then
normalises their output to the calendar's deviation register (docs/deviations.md, D1).

Usage: python -I oracle/oracle.py --tzdir DIR --tzsha SHA256 IN.jsonl OUT.jsonl
"""

import argparse
import hashlib
import importlib.abc
import json
import os
import re
import sys
import zoneinfo
from datetime import date, datetime, timedelta, timezone
from itertools import islice

UTC = timezone.utc
HORIZON = datetime(2200, 1, 1, tzinfo=UTC)
MAX_TAKE = 5000


class _NoBundledTzdata(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name == "tzdata" or name.startswith("tzdata."):
            raise ModuleNotFoundError("the oracle must not read the bundled tzdata package")
        return None


def pin_tzdb(tzdir, expected_sha):
    sys.meta_path.insert(0, _NoBundledTzdata())
    for name in list(sys.modules):
        if name == "tzdata" or name.startswith("tzdata."):
            del sys.modules[name]
    actual = tree_digest(tzdir)
    if actual != expected_sha:
        raise SystemExit(f"TZif tree {tzdir} has digest {actual}, expected {expected_sha}")
    zoneinfo.reset_tzpath(to=[os.path.abspath(tzdir)])
    zoneinfo.ZoneInfo.clear_cache()


def tree_digest(directory):
    entries = []
    for base, _dirs, files in os.walk(directory):
        for name in files:
            full = os.path.join(base, name)
            rel = os.path.relpath(full, directory).replace(os.sep, "/")
            with open(full, "rb") as handle:
                entries.append((rel, hashlib.sha256(handle.read()).hexdigest()))
    entries.sort()
    return hashlib.sha256("".join(f"{r}\t{h}\n" for r, h in entries).encode()).hexdigest()


_TZDIR = None


def zone(name):
    path = os.path.join(_TZDIR, *name.split("/"))
    if not os.path.isfile(path):
        raise ValueError(f"unknown zone {name}")
    return zoneinfo.ZoneInfo(name)


# Values -------------------------------------------------------------------------------

_DATE = re.compile(r"^(\d{4})(\d{2})(\d{2})$")
_DATETIME = re.compile(r"^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$")


def parse_value(text, tz):
    m = _DATE.match(text)
    if m:
        return date(int(m[1]), int(m[2]), int(m[3]))
    m = _DATETIME.match(text)
    if not m:
        raise ValueError(f"bad value {text}")
    dt = datetime(*(int(m[i]) for i in range(1, 7)))
    if m[7]:
        return dt.replace(tzinfo=UTC)
    return dt.replace(tzinfo=tz) if tz is not None else dt


def local_text(value):
    if not isinstance(value, datetime):
        return value.strftime("%Y%m%d")
    text = value.strftime("%Y%m%dT%H%M%S")
    return text + "Z" if value.tzinfo is UTC else text


def utc_text(value):
    if not isinstance(value, datetime) or value.tzinfo is None:
        return None
    return value.replace(fold=0).astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def nonexistent(value):
    if not isinstance(value, datetime) or value.tzinfo is None or value.tzinfo is UTC:
        return False
    wall = value.replace(fold=0, tzinfo=None)
    back = value.replace(fold=0).astimezone(UTC).astimezone(value.tzinfo).replace(tzinfo=None)
    return back != wall


def sort_key(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return (value.isoformat(), "")
        return (value.replace(fold=0).astimezone(UTC).isoformat(), local_text(value))
    return (value.isoformat(), "")


# Resolution of a single local time ------------------------------------------------------


def resolve(vector):
    tz = zone(vector["zone"])
    wall = parse_value(vector["local"], None)
    offsets = sorted(
        {
            int(wall.replace(tzinfo=tz, fold=f).utcoffset().total_seconds())
            for f in (0, 1)
            if wall.replace(tzinfo=tz, fold=f).astimezone(UTC).astimezone(tz).replace(tzinfo=None) == wall
        }
    )
    first = wall.replace(tzinfo=tz, fold=0)
    if not offsets:
        kind = "gap"
    elif len(offsets) == 2:
        kind = "overlap"
        offsets = [int(wall.replace(tzinfo=tz, fold=0).utcoffset().total_seconds()),
                   int(wall.replace(tzinfo=tz, fold=1).utcoffset().total_seconds())]
    else:
        kind = "ok"
    return {
        "class": kind,
        "offsets": offsets,
        "utc": utc_text(first),
        "utcOffset": int(first.utcoffset().total_seconds()),
    }


# Recurrence expansion -----------------------------------------------------------------


def rule_parts(rrule):
    return [p for p in rrule.split(";") if p]


def with_until(rrule, until_utc):
    parts = [p for p in rule_parts(rrule) if not p.startswith("COUNT=") and not p.startswith("UNTIL=")]
    return ";".join(parts + ["UNTIL=" + until_utc.strftime("%Y%m%dT%H%M%SZ")])


def count_of(rrule):
    for p in rule_parts(rrule or ""):
        if p.startswith("COUNT="):
            return int(p[6:])
    return None


def finite(vector):
    return finite_rule(vector.get("rrule"))


def finite_rule(rrule):
    return not rrule or any(p.startswith(("COUNT=", "UNTIL=")) for p in rule_parts(rrule))


class Dateutil:
    name = "dateutil"

    def __init__(self, vector, tz):
        self.vector, self.tz = vector, tz

    def rule_only(self, rrule):
        from dateutil.rrule import rrulestr

        start = parse_value(self.vector["dtstart"], self.tz)
        rule = rrulestr(rrule, dtstart=_as_datetime(start))
        count = count_of(rrule)
        first = next(iter(rule), None)
        if first != _as_datetime(start):
            # RFC 5545: DTSTART is always the first instance and counts toward COUNT.
            if count is not None:
                rule = rule.replace(count=count - 1) if count > 1 else None
            return _chain_sorted([_as_datetime(start)], rule)
        return iter(rule)

    def expand(self, rrule):
        from dateutil.rrule import rrulestr, rruleset

        start = parse_value(self.vector["dtstart"], self.tz)
        rset = rruleset()
        if rrule:
            rule = rrulestr(rrule, dtstart=_as_datetime(start))
            count = count_of(rrule)
            if next(iter(rule), None) != _as_datetime(start):
                rset.rdate(_as_datetime(start))
                if count is not None:
                    rule = rule.replace(count=count - 1) if count > 1 else None
            if rule is not None:
                rset.rrule(rule)
        else:
            rset.rdate(_as_datetime(start))
        for v in self.vector.get("rdate", []):
            rset.rdate(_as_datetime(parse_value(v, self.tz)))
        for v in self.vector.get("exdate", []):
            rset.exdate(_as_datetime(parse_value(v, self.tz)))
        return (_restore_kind(dt, start) for dt in rset)


class RecurringIcalEvents:
    name = "recurring-ical-events"

    def __init__(self, vector, tz):
        self.vector, self.tz = vector, tz

    def _calendar(self, rrule, with_sets=True):
        import icalendar

        lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//chiselkit//calendar-oracle//EN", "BEGIN:VEVENT",
                 "UID:" + self.vector["id"], "DTSTAMP:20000101T000000Z", self._prop("DTSTART", self.vector["dtstart"])]
        if rrule:
            lines.append("RRULE:" + rrule)
        if with_sets:
            for v in self.vector.get("rdate", []):
                lines.append(self._prop("RDATE", v))
            for v in self.vector.get("exdate", []):
                lines.append(self._prop("EXDATE", v))
        lines += ["END:VEVENT", "END:VCALENDAR", ""]
        return icalendar.Calendar.from_ical("\r\n".join(lines))

    def _prop(self, name, value):
        if _DATE.match(value):
            return f"{name};VALUE=DATE:{value}"
        if value.endswith("Z") or self.tz is None:
            return f"{name}:{value}"
        return f"{name};TZID={self.vector['zone']}:{value}"

    def _iterate(self, calendar, rrule):
        import recurring_ical_events

        query = recurring_ical_events.of(calendar)
        if finite_rule(rrule):
            items = [e["DTSTART"].dt for e in query.all()]
            return iter(sorted(items, key=sort_key))
        earliest = _as_datetime(parse_value(self.vector["dtstart"], self.tz)) - timedelta(days=1)
        return _checked_order(e["DTSTART"].dt for e in query.after(earliest))

    def rule_only(self, rrule):
        return self._iterate(self._calendar(rrule, with_sets=False), rrule)

    def expand(self, rrule):
        return self._iterate(self._calendar(rrule), rrule)


def _as_datetime(value):
    return value if isinstance(value, datetime) else datetime(value.year, value.month, value.day)


def _restore_kind(value, start):
    return value.date() if not isinstance(start, datetime) else value


def _chain_sorted(first, rule):
    yield from first
    if rule is not None:
        yield from rule


def _checked_order(iterator):
    last = None
    for value in iterator:
        key = sort_key(value)
        if last is not None and key < last:
            raise RuntimeError("recurring-ical-events yielded occurrences out of order")
        last = key
        yield value


def expand(vector, engine_cls):
    tz = zone(vector["zone"]) if vector.get("zone") else None
    engine = engine_cls(vector, tz)
    rrule = vector.get("rrule")
    take = vector.get("take", MAX_TAKE)
    notes = []
    start = parse_value(vector["dtstart"], tz)
    explicit = {local_text(parse_value(v, tz)) for v in vector.get("rdate", [])} | {local_text(start)}

    def generated_gap(value):
        return nonexistent(value) and local_text(value) not in explicit

    count = count_of(rrule)
    if rrule and count is not None:
        rule_instances = list(islice(engine.rule_only(rrule), count))
        if any(generated_gap(v) for v in rule_instances):
            # D1: nonexistent RRULE instances are skipped and not counted. Regenerate without
            # COUNT, keep the first COUNT existing instances, then bound the rule by UNTIL.
            uncounted = engine.rule_only(";".join(p for p in rule_parts(rrule) if not p.startswith("COUNT=")))
            kept = list(islice((v for v in uncounted if not generated_gap(v)), count))
            rrule = with_until(rrule, kept[-1].replace(fold=0).astimezone(UTC))
            notes.append("count-regenerated")

    out = []
    for value in engine.expand(rrule):
        if isinstance(value, datetime) and value.tzinfo is not None and value.astimezone(UTC) >= HORIZON:
            break
        if generated_gap(value):
            notes.append("gap-dropped:" + local_text(value))
            continue
        out.append(value)
        if len(out) >= take:
            break
    out.sort(key=sort_key)
    return {
        "instances": [[local_text(v), utc_text(v)] for v in out],
        "complete": finite(vector) and len(out) < take,
        "notes": notes,
    }


def run(vector):
    if vector["kind"] == "resolve":
        return {"id": vector["id"], "kind": "resolve", **resolve(vector)}
    if vector["kind"] != "expand":
        raise ValueError(f"unknown vector kind {vector['kind']}")
    results = {cls.name: expand(vector, cls) for cls in (Dateutil, RecurringIcalEvents)}
    a, b = results["dateutil"], results["recurring-ical-events"]
    record = {"id": vector["id"], "kind": "expand", "instances": a["instances"], "complete": a["complete"],
              "normalised": sorted(set(a["notes"]))}
    if a["instances"] != b["instances"]:
        known = vector.get("oracleDisagreement")
        if not known:
            raise SystemExit(f"oracles disagree on {vector['id']}:\n dateutil {a['instances']}\n rie {b['instances']}")
        record["disagreement"] = {"note": known, "recurring-ical-events": b["instances"]}
    return record


def main(argv=None):
    global _TZDIR
    parser = argparse.ArgumentParser()
    parser.add_argument("--tzdir", required=True)
    parser.add_argument("--tzsha", required=True)
    parser.add_argument("input")
    parser.add_argument("output")
    args = parser.parse_args(argv)
    pin_tzdb(args.tzdir, args.tzsha)
    _TZDIR = os.path.abspath(args.tzdir)
    with open(args.input, encoding="utf-8") as handle:
        vectors = [json.loads(line) for line in handle if line.strip()]
    with open(args.output, "w", encoding="utf-8", newline="\n") as handle:
        for vector in vectors:
            handle.write(json.dumps(run(vector), sort_keys=True, separators=(",", ":")) + "\n")


def configure(tzdir, tzsha):
    global _TZDIR
    pin_tzdb(tzdir, tzsha)
    _TZDIR = os.path.abspath(tzdir)


if __name__ == "__main__":
    main()
