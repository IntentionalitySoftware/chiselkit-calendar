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
    return text + "Z" if is_utc(value) else text


def is_utc(value):
    """recurring-ical-events returns UTC values with zoneinfo's UTC rather than datetime.timezone.utc."""
    return value.tzinfo is UTC or getattr(value.tzinfo, "key", None) == "UTC"


def utc_text(value):
    if not isinstance(value, datetime) or value.tzinfo is None:
        return None
    return value.replace(fold=0).astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def nonexistent(value):
    if not isinstance(value, datetime) or value.tzinfo is None or is_utc(value):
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
        days = set()
        for v in self.vector.get("exdate", []):
            value = parse_value(v, self.tz)
            if isinstance(start, datetime) and not isinstance(value, datetime):
                # A DATE EXDATE on a timed series removes that local day (as recurring-ical-events does).
                days.add(value)
            else:
                rset.exdate(_as_datetime(value))
        return (_restore_kind(dt, start) for dt in rset if not (days and dt.date() in days))


class RecurringIcalEvents:
    name = "recurring-ical-events"

    def __init__(self, vector, tz):
        self.vector, self.tz = vector, tz

    def _calendar(self, rrule, with_sets=True):
        import icalendar

        rrule = self._dtstart_counts(rrule)

        lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//chiselkit//calendar-oracle//EN", "BEGIN:VEVENT",
                 "UID:" + self.vector["id"], "DTSTAMP:20000101T000000Z", self._prop("DTSTART", self.vector["dtstart"])]
        if rrule:
            lines.append("RRULE:" + rrule)
        if with_sets:
            for v in self.vector.get("rdate", []):
                lines.append(self._prop("RDATE", v))
            for v in self.vector.get("exdate", []):
                lines.append(self._prop("EXDATE", v))
        if with_sets and self.vector.get("dtend"):
            lines.append(self._prop("DTEND", self.vector["dtend"]))
        if with_sets and self.vector.get("duration"):
            lines.append("DURATION:" + self.vector["duration"])
        lines.append("END:VEVENT")
        if with_sets:
            for o in self.vector.get("overrides", []):
                rid = self._prop("RECURRENCE-ID", o["rid"])
                if o.get("range"):
                    name, _, value = rid.partition(":")
                    rid = name + ";RANGE=THISANDFUTURE:" + value
                lines += ["BEGIN:VEVENT", "UID:" + self.vector["id"], "DTSTAMP:20000101T000000Z", rid,
                          self._prop("DTSTART", o["start"])]
                if o.get("end"):
                    lines.append(self._prop("DTEND", o["end"]))
                if o.get("dur"):
                    lines.append("DURATION:" + o["dur"])
                if o.get("status"):
                    lines.append("STATUS:" + o["status"])
                lines.append("END:VEVENT")
        lines += ["END:VCALENDAR", ""]
        return icalendar.Calendar.from_ical("\r\n".join(lines))

    def _dtstart_counts(self, rrule):
        """O1: RFC 5545 counts DTSTART toward COUNT even when it does not match the rule.
        recurring-ical-events emits such a DTSTART but does not count it, so lower its COUNT by one."""
        from dateutil.rrule import rrulestr

        count = count_of(rrule)
        if not rrule or count is None:
            return rrule
        start = _as_datetime(parse_value(self.vector["dtstart"], self.tz))
        if next(iter(rrulestr(rrule, dtstart=start)), None) == start:
            return rrule
        if count == 1:
            return None
        return ";".join(p if not p.startswith("COUNT=") else f"COUNT={count - 1}" for p in rule_parts(rrule))

    def _prop(self, name, value):
        if isinstance(value, dict):
            end = value.get("end") or value.get("dur")
            tzid = "" if value["start"].endswith("Z") or self.tz is None else f";TZID={self.vector['zone']}"
            return f"{name};VALUE=PERIOD{tzid}:{value['start']}/{end}"
        if _DATE.match(value):
            return f"{name};VALUE=DATE:{value}"
        if value.endswith("Z") or self.tz is None:
            return f"{name}:{value}"
        return f"{name};TZID={self.vector['zone']}:{value}"

    def _iterate(self, calendar, rrule, checked=True):
        import recurring_ical_events

        query = recurring_ical_events.of(calendar)
        if finite_rule(rrule):
            items = [e["DTSTART"].dt for e in query.all()]
            return iter(sorted(items, key=sort_key))
        starts = [self.vector["dtstart"], *(_rdate_start(v) for v in self.vector.get("rdate", []))]
        earliest = min(_order(_as_datetime(parse_value(v, self.tz))) for v in starts)
        if self.tz is not None and not _DATE.match(self.vector["dtstart"]):
            earliest = earliest.replace(tzinfo=UTC).astimezone(self.tz)
        values = (e["DTSTART"].dt for e in query.after(earliest - timedelta(days=1)))
        # Rule-only iteration (D1 COUNT regeneration) is in wall-clock order, which differs from instant
        # order only around a skipped day (e.g. Pacific/Kanton 1994-12-31); those instances are dropped.
        return _checked_order(values) if checked else values

    def rule_only(self, rrule):
        return self._iterate(self._calendar(rrule, with_sets=False), rrule, checked=False)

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


def normalise_until(vector, rrule, tz, notes):
    """UNTIL in the form of DTSTART, encoding the kit's rules (docs/deviations.md U1, U2).

    dateutil refuses an UNTIL whose type differs from DTSTART's, and recurring-ical-events reads a
    DATE or floating UNTIL as UTC. The kit: with a zoned or UTC DTSTART, a DATE UNTIL includes that
    whole local day (U1) and a floating UNTIL is a wall time in the DTSTART zone (U2); with a floating
    or DATE DTSTART, UNTIL is compared by its wall-clock digits (as recurring-ical-events does) and a
    DATE UNTIL includes the whole day (U1).
    """
    parts = rule_parts(rrule)
    until = next((p[6:] for p in parts if p.startswith("UNTIL=")), None)
    if until is None:
        return rrule
    start = vector["dtstart"]
    timed_tz = None if _DATE.match(start) else (UTC if start.endswith("Z") else tz)
    is_date = bool(_DATE.match(until))
    is_utc = until.endswith("Z")
    new = None
    if timed_tz is not None:
        if is_date:
            wall = datetime(int(until[0:4]), int(until[4:6]), int(until[6:8]), 23, 59, 59)
            new = wall.replace(tzinfo=timed_tz, fold=0).astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")
            notes.append("until-date-whole-day")
        elif not is_utc:
            wall = parse_value(until, None)
            new = wall.replace(tzinfo=timed_tz, fold=0).astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")
            notes.append("until-floating-in-dtstart-zone")
    else:
        if is_utc:
            new = until[:-1]
            notes.append("until-as-written")
        elif is_date and not _DATE.match(start):
            new = until + "T235959"
            notes.append("until-date-whole-day")
    if new is None:
        return rrule
    return ";".join(p if not p.startswith("UNTIL=") else "UNTIL=" + new for p in parts)


def _rdate_start(value):
    return value["start"] if isinstance(value, dict) else value


def _spec(start_text, end_text, dur_text, tz):
    """Duration rule of a component (RFC 5545 3.3.10): DTEND gives an exact duration, DURATION a nominal one."""
    if end_text:
        a, b = parse_value(start_text, tz), parse_value(end_text, tz)
        if not isinstance(a, datetime):
            return ("days", (b - a).days, 0)
        if a.tzinfo is not None:
            return ("exact", 0, int((b.astimezone(UTC) - a.astimezone(UTC)).total_seconds()))
        return ("exact", 0, int((b - a).total_seconds()))
    if dur_text:
        m = re.match(r"^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$", dur_text)
        n = lambda i: int(m[i]) if m[i] else 0
        return ("nominal", n(1) * 7 + n(2), n(3) * 3600 + n(4) * 60 + n(5))
    return ("days", 1, 0) if _DATE.match(start_text) else ("exact", 0, 0)


def _end(start, spec):
    kind, days, secs = spec
    if not isinstance(start, datetime):
        return start + timedelta(days=days)
    if start.tzinfo is None:
        return start + timedelta(days=days, seconds=secs)
    if kind == "exact":
        return (start.astimezone(UTC) + timedelta(seconds=secs)).astimezone(start.tzinfo)
    wall = start.replace(tzinfo=None) + timedelta(days=days)
    return (wall.replace(tzinfo=start.tzinfo, fold=0).astimezone(UTC) + timedelta(seconds=secs)).astimezone(start.tzinfo)


def _exact_utc_text(value):
    """UTC of a computed end, keeping its fold: an exact end can be the second occurrence of a repeated wall time."""
    if not isinstance(value, datetime) or value.tzinfo is None:
        return None
    return value.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def _order(value):
    if isinstance(value, datetime):
        return value.replace(fold=0).astimezone(UTC).replace(tzinfo=None) if value.tzinfo is not None else value
    return datetime(value.year, value.month, value.day)


def expand_set(vector):
    """Full sets (RRULE, RDATE incl. PERIOD, EXDATE, RECURRENCE-ID overrides incl. THISANDFUTURE).

    dateutil has no RECURRENCE-ID model, so sets run on recurring-ical-events alone. The adapter
    applies D1 by RECURRENCE-ID (an override always stands, as an explicit value), and recomputes
    each end with the kit's duration rule (RFC 5545 3.3.10; deviation E1).
    """
    import recurring_ical_events

    tz = zone(vector["zone"]) if vector.get("zone") else None
    engine = RecurringIcalEvents(vector, tz)
    notes = []
    rrule = vector.get("rrule")
    if rrule:
        rrule = normalise_until(vector, rrule, tz, notes)
    start = parse_value(vector["dtstart"], tz)
    explicit = {local_text(parse_value(_rdate_start(v), tz)) for v in vector.get("rdate", [])} | {local_text(start)}
    overrides = {local_text(parse_value(o["rid"], tz)): o for o in vector.get("overrides", [])}
    futures = sorted(((_order(parse_value(o["rid"], tz)), o) for o in vector.get("overrides", []) if o.get("range")), key=lambda x: x[0])

    def generated_gap(value):
        return nonexistent(value) and local_text(value) not in explicit

    def rule_gap(value):
        return nonexistent(value) and local_text(value) != local_text(start)

    count = count_of(rrule)
    if rrule and count is not None:
        rule_instances = list(islice(engine.rule_only(rrule), count))
        if any(rule_gap(v) for v in rule_instances):
            uncounted = engine.rule_only(";".join(p for p in rule_parts(rrule) if not p.startswith("COUNT=")))
            kept = list(islice((v for v in uncounted if not rule_gap(v)), count))
            rrule = with_until(rrule, kept[-1].replace(fold=0).astimezone(UTC))
            notes.append("count-regenerated")
    master_spec = _spec(vector["dtstart"], vector.get("dtend"), vector.get("duration"), tz)
    rdate_specs = {}
    for v in vector.get("rdate", []):
        if isinstance(v, dict):
            rdate_specs[local_text(parse_value(v["start"], tz))] = _spec(v["start"], v.get("end"), v.get("dur"), tz)

    query = recurring_ical_events.of(engine._calendar(rrule))
    take = vector.get("take", MAX_TAKE)
    if finite_rule(rrule):
        components = list(query.all())
    else:
        starts = [vector["dtstart"], *(_rdate_start(v) for v in vector.get("rdate", []))]
        first = min(_order(_as_datetime(parse_value(v, tz))) for v in starts) - timedelta(days=3)
        if tz is not None and not _DATE.match(vector["dtstart"]):
            first = first.replace(tzinfo=UTC).astimezone(tz)
        components = list(query.between(first, first + timedelta(days=60 + take * 15)))
    out = []
    for c in components:
        value = c["DTSTART"].dt
        rid = c["RECURRENCE-ID"].dt if c.get("RECURRENCE-ID") else value
        rid_text = local_text(rid)
        override = overrides.get(rid_text)
        if override is None and generated_gap(rid):
            notes.append("gap-dropped:" + rid_text)
            continue
        if override is not None:
            spec = _spec(override["start"], override.get("end"), override.get("dur"), tz)
        else:
            future = None
            for key, o in futures:
                if key < _order(rid):
                    future = o
            if future is not None:
                spec = _spec(future["start"], future.get("end"), future.get("dur"), tz)
            else:
                spec = rdate_specs.get(rid_text, master_spec)
        end = _end(value, spec)
        out.append((value, rid, end))
    out.sort(key=lambda x: (_order(x[0]), _order(x[1])))
    out = out[:take]
    return {
        "id": vector["id"],
        "kind": "set",
        "instances": [[local_text(r), local_text(v), utc_text(v), local_text(e), _exact_utc_text(e)] for v, r, e in out],
        "complete": finite_rule(rrule) and len(out) < take,
        "normalised": sorted(set(notes)),
        "engines": ["recurring-ical-events"],
    }


def expand(vector, engine_cls):
    tz = zone(vector["zone"]) if vector.get("zone") else None
    engine = engine_cls(vector, tz)
    rrule = vector.get("rrule")
    take = vector.get("take", MAX_TAKE)
    notes = []
    if rrule:
        rrule = normalise_until(vector, rrule, tz, notes)
    start = parse_value(vector["dtstart"], tz)
    explicit = {local_text(parse_value(v, tz)) for v in vector.get("rdate", [])} | {local_text(start)}

    def generated_gap(value):
        return nonexistent(value) and local_text(value) not in explicit

    def rule_gap(value):
        return nonexistent(value) and local_text(value) != local_text(start)

    count = count_of(rrule)
    if rrule and count is not None:
        rule_instances = list(islice(engine.rule_only(rrule), count))
        if any(rule_gap(v) for v in rule_instances):
            # D1: nonexistent RRULE instances are skipped and not counted (even when an RDATE repeats
            # that wall time: the RDATE stands on its own). Regenerate without COUNT, keep the first
            # COUNT existing instances, then bound the rule by UNTIL.
            uncounted = engine.rule_only(";".join(p for p in rule_parts(rrule) if not p.startswith("COUNT=")))
            kept = list(islice((v for v in uncounted if not rule_gap(v)), count))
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


def _rie_wall_collision(vector, du, rie):
    """R2: recurring-ical-events identifies EXDATEs and instances by their UTC wall time and their local
    wall time interchangeably, so an EXDATE whose UTC (or local) wall time equals another instance's
    local (or UTC) wall time removes that instance too. Explained when every instance rie lost is such
    a collision; the record keeps dateutil's instances."""
    tz = zone(vector["zone"]) if vector.get("zone") else None
    if tz is None:
        return None
    utc_walls, local_walls = set(), set()
    for v in vector.get("exdate", []):
        value = parse_value(v, tz)
        if isinstance(value, datetime) and value.tzinfo is not None:
            utc_walls.add(value.replace(fold=0).astimezone(UTC).strftime("%Y%m%dT%H%M%S"))
            local_walls.add(local_text(value))
    lost = [i for i in du if i not in rie]
    collides = lambda i: i[0] in utc_walls or (i[1] is not None and i[1][:-1] in local_walls)
    extra = [i for i in rie if i not in du]
    truncated = len(du) == vector.get("take", MAX_TAKE) and all(i[1] is not None and du[-1][1] is not None and i[1] > du[-1][1] for i in extra)
    if lost and (not extra or truncated) and all(collides(i) for i in lost):
        return "R2: recurring-ical-events matched an EXDATE's UTC wall time against an instance's local wall time"
    return None


def run(vector):
    if vector["kind"] == "resolve":
        return {"id": vector["id"], "kind": "resolve", **resolve(vector)}
    if vector["kind"] == "set":
        return expand_set(vector)
    if vector["kind"] != "expand":
        raise ValueError(f"unknown vector kind {vector['kind']}")
    results = {cls.name: expand(vector, cls) for cls in (Dateutil, RecurringIcalEvents)}
    a, b = results["dateutil"], results["recurring-ical-events"]
    record = {"id": vector["id"], "kind": "expand", "instances": a["instances"], "complete": a["complete"],
              "normalised": sorted(set(a["notes"]))}
    if a["instances"] != b["instances"]:
        known = vector.get("oracleDisagreement") or _rie_wall_collision(vector, a["instances"], b["instances"])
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
