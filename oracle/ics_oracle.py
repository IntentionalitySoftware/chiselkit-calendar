r"""Semantic .ics oracle for @chiselkit/calendar M3 (import/export).

External test tooling only. Parses an original .ics and the kit's exported .ics with the locked
icalendar 7.3.3, reduces each to a canonical semantic form, compares them, and checks every
VTIMEZONE in the exported file against the pinned tzdb.

Usage: python -I oracle/ics_oracle.py --tzdir DIR --tzsha SHA256 IN.jsonl OUT.jsonl

Each input line is {"id", "original": path, "exported": path}. Each output line is
{"id", "match", "diffs", "semantic", "zones", "counts", "warnings"}; see SEMANTIC FORM below.
The process exits non-zero only on a crash; parse failures are reported as match=false.

SEMANTIC FORM (all keys sorted on output)
  {"calendar": {PROP: P | [P, ...]},
   "events": [{"uid": str, "recurrenceId": T | null, "props": {PROP: P | [P, ...]},
               "components": [C, ...]}],                     # sorted by (uid, recurrenceId)
   "components": [{"key": "NAME|UID[|rid]" or "NAME|#n", "name": str, "props": {...},
                   "components": [C, ...]}],                 # calendar-level non-VEVENT, sorted by key
   "availability": [{"props": {...}, "available": [A, ...], "components": [C, ...]}]}  # sorted
  C = {"name": str, "props": {...}, "components": [C, ...]}  # ordered as in the source
  P = {"params": {PARAM: [str, ...]}, "value": V}
  V = str (TEXT, URI, CAL-ADDRESS with lower-cased scheme) | int | float | bool | [lat, lon] (GEO)
    | T | [T, ...] (EXDATE/RDATE: all lines flattened and sorted) | [str, ...] (CATEGORIES: flattened)
    | {PART: [str | T, ...]} (RECUR) | {"raw": str} (X- and unknown properties: to_ical() text)
    | {"binary": base64} | {"utcOffset": seconds} | {"broken": raw}
  T = {"date": "YYYY-MM-DD"} | {"utc": "YYYY-MM-DDTHH:MM:SSZ"}
    | {"zoned": "YYYY-MM-DDTHH:MM:SSZ", "local": "YYYY-MM-DDTHH:MM:SS"} | {"floating": "YYYY-MM-DDTHH:MM:SS"}
    | {"unresolved": "YYYY-MM-DDTHH:MM:SS"}               # TZID present but icalendar could not resolve it
    | {"period": {"start": T, "end": T} | {"start": T, "duration": D}} | D
  D = {"duration": {"sign": 1 | -1, "days": int, "seconds": int, "total": int}}  # days = 7*W + D (nominal)
  A = {"days": ["MO", ...], "start": "HH:MM:SS", "end": "HH:MM:SS", "endDayOffset": int,
       "zone": [offset at 2027-01-15T12:00Z, offset at 2027-07-15T12:00Z] | null, "props": {...},
       "rule": {RRULE parts other than BYDAY (and FREQ when WEEKLY)}}   # "rule" only when non-empty
  Dropped: VCALENDAR PRODID, VERSION, CALSCALE:GREGORIAN; DTSTAMP in VEVENT, VAVAILABILITY and
  AVAILABLE; UID in VAVAILABILITY and AVAILABLE; TZID and VALUE parameters everywhere; VTIMEZONEs.

ZONES: for every VTIMEZONE in the exported file the UTC offset implied by the VTIMEZONE definition
itself (Timezone.get_transitions(), never icalendar's IANA shortcut) must equal
zoneinfo.ZoneInfo(TZID) from the pinned tree at every transition t-1s and t and at 12:00Z on the 1st
and 15th of every month, for the years from the first observance's DTSTART through max(that, 2030).
Only instants at or after the first onset (earliest observance DTSTART minus its TZOFFSETFROM) are
checked: RFC 5545 defines no offset before it.
The dateutil tzinfo from Timezone.to_tz(lookup_tzid=False) is cross-checked at the monthly points.

icalendar 7.3.3 quirks handled here
  1. Contentlines.from_ical decodes the whole input as UTF-8 *before* unfolding, so a fold that
     splits a multi-byte character (Google/Outlook fold at 75 octets) makes the strict decode fail and
     icalendar silently falls back to errors="replace" (U+FFFD for every split character). We unfold
     at the byte level first with the same pattern icalendar uses (CRLF or LF, then optional blank
     lines, then one space or tab) and hand icalendar the unfolded bytes.
  2. VTIMEZONEs whose TZID is not a zoneinfo key (Windows names, "Customized Time Zone",
     "tzone://Microsoft/Utc", "/mozilla.org/..." prefixes) are turned into dateutil tzical zones and
     cached in a process-global cache keyed by TZID, first definition wins. We reset that cache
     (tzp.use_zoneinfo()) before every parse so the original and exported files cannot leak zone
     definitions into each other. A TZID that IS a zoneinfo key (America/Chicago, US/Central,
     Asia/Calcutta) ignores the VTIMEZONE in the file entirely and uses the pinned tree. A Windows
     name without a VTIMEZONE falls back to icalendar's WINDOWS_TO_OLSON table; one with a VTIMEZONE
     uses the VTIMEZONE (when the VTIMEZONE precedes its first use; a forward reference resolves via
     WINDOWS_TO_OLSON and then sticks in the cache).
  3. vDuration.from_ical returns a datetime.timedelta, which normalises PT24H to 1 day, so P1D and
     PT24H are indistinguishable after parsing. We wrap vDuration.from_ical to attach the nominal
     (sign, days, seconds) split of the source text.
  4. Parameter values: icalendar applies RFC 6868 (^n becomes os.linesep, ^' becomes ", ^^ becomes ^)
     and also (non-standard) treats \\ \, \; \: inside parameter values as escapes. Both files are
     parsed the same way, so the comparison is unaffected; values are reported as icalendar decodes them.
  5. A DATE value (8 characters) in RDATE/EXDATE with a resolvable TZID becomes a zoned midnight
     datetime; a DATE-TIME with both TZID and a trailing Z is read as wall time in the TZID zone.
  6. Content-line splitting stops at the first unquoted ':', so an unquoted parameter value holding a
     URL-like name (Exchange writes DTSTART;TZID=tzone://Microsoft/Utc:...) splits the line inside the
     parameter and the property becomes vBroken. The kit's parser accepts an unquoted parameter value
     that contains ':' when the ':' is followed by '//'; we apply exactly that rule before parsing by
     double-quoting each unquoted comma-separated parameter value element that contains "://".
     Nothing else is rewritten.
  7. Timezone.from_tzinfo() writes each observance's DTSTART as the wall time *after* the transition
     (03:00 for a US spring-forward) while RFC 5545 defines it in the prior offset (02:00), so its
     VTIMEZONEs are an hour late at every transition; the zones check flags them. Do not use it as a
     reference.
  8. X- and unknown properties are parsed verbatim (vUnknown, no unescaping) unless they carry a
     VALUE parameter, in which case icalendar uses that value type; we always compare their
     to_ical() text.
"""

import argparse
import bisect
import importlib.util
import json
import os
import re
import sys
from datetime import date, datetime, time, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("calendar_oracle", os.path.join(HERE, "oracle.py"))
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)

UTC = timezone.utc
MAX_DIFFS = 20
LAST_ZONE_YEAR = 2030
WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
FINGERPRINT_AT = (datetime(2027, 1, 15, 12, tzinfo=UTC), datetime(2027, 7, 15, 12, tzinfo=UTC))
CAL_ADDRESS_PARAMS = {"DELEGATED-FROM", "DELEGATED-TO", "MEMBER", "SENT-BY"}
EVENT_DROP = {"DTSTAMP"}
AVAILABILITY_DROP = {"DTSTAMP", "UID"}
AVAILABLE_CONSUMED = {"DTSTAMP", "UID", "DTSTART", "DTEND", "DURATION", "RRULE"}

# icalendar's UFOLD (parser/content_line.py), applied to bytes instead of decoded text.
_UNFOLD = re.compile(rb"(?:(?<!\n)\r\n|(?<![\r\n])\n)(?:\r?\n)*[ \t]")
_SCHEME = re.compile(r"^([A-Za-z][A-Za-z0-9+.\-]*):")


def configure(tzdir, tzsha):
    base.configure(tzdir, tzsha)


# Parsing --------------------------------------------------------------------------------


class NominalDuration(timedelta):
    """A timedelta that remembers the nominal day/second split of its iCalendar text."""

    nominal = None


_duration_patched = False


def _patch_duration():
    global _duration_patched
    if _duration_patched:
        return
    from icalendar.prop.dt import duration as mod

    original = mod.vDuration.from_ical

    def from_ical(ical):
        td = original(ical)
        sign, weeks, days, hours, minutes, seconds = mod.DURATION_REGEX.match(ical).groups()
        out = NominalDuration(days=td.days, seconds=td.seconds, microseconds=td.microseconds)
        out.nominal = (
            -1 if sign == "-" else 1,
            int(weeks or 0) * 7 + int(days or 0),
            int(hours or 0) * 3600 + int(minutes or 0) * 60 + int(seconds or 0),
        )
        return out

    mod.vDuration.from_ical = staticmethod(from_ical)
    _duration_patched = True


def unfold(data):
    return _UNFOLD.sub(b"", data)


def _quote_url_params(line):
    i, n = 0, len(line)
    while i < n and line[i:i + 1] not in (b";", b":"):
        i += 1
    if line[i:i + 1] != b";":
        return line
    out, changed = bytearray(line[:i]), False
    while line[i:i + 1] == b";":
        eq = line.find(b"=", i + 1)
        if eq < 0 or any(c in line[i + 1:eq] for c in (b":", b";", b'"')):
            return line
        out += line[i:eq + 1]
        i = eq + 1
        while True:
            if line[i:i + 1] == b'"':
                close = line.find(b'"', i + 1)
                if close < 0:
                    return line
                out += line[i:close + 1]
                i = close + 1
            else:
                k = i
                while k < n:
                    c = line[k:k + 1]
                    if c in (b";", b",") or (c == b":" and line[k + 1:k + 3] != b"//"):
                        break
                    k += 1
                value = line[i:k]
                if b"://" in value:
                    out += b'"' + value + b'"'
                    changed = True
                else:
                    out += value
                i = k
            if line[i:i + 1] != b",":
                break
            out += b","
            i += 1
    return bytes(out) + line[i:] if changed else line


def lenient_quote(data):
    """Quote unquoted parameter values containing '://' (quirk 6) in unfolded data."""
    if b"://" not in data:
        return data
    return b"\n".join(_quote_url_params(line) for line in data.split(b"\n"))


def parse(data, warnings, label):
    import icalendar
    from icalendar.timezone import tzp

    _patch_duration()
    tzp.use_zoneinfo()
    flat = lenient_quote(unfold(data))
    try:
        flat.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        warnings.append(f"{label}: invalid UTF-8 after byte-level unfolding ({exc})")
    calendars = icalendar.Calendar.from_ical(flat, multiple=True)
    if len(calendars) != 1:
        raise ValueError(f"expected exactly one VCALENDAR, found {len(calendars)}")
    return calendars[0]


# Values ---------------------------------------------------------------------------------


def _wall(dt):
    return dt.replace(tzinfo=None).strftime("%Y-%m-%dT%H:%M:%S")


def _utc(dt):
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def norm_duration(td):
    nominal = getattr(td, "nominal", None)
    if nominal is None:
        sign = -1 if td < timedelta(0) else 1
        mag = -td if sign < 0 else td
        nominal = (sign, mag.days, mag.seconds)
    return {"duration": {"sign": nominal[0], "days": nominal[1], "seconds": nominal[2],
                         "total": int(td.total_seconds())}}


def norm_time(value, zoned, warnings=None, where=""):
    if isinstance(value, tuple):
        start, other = value
        key = "duration" if isinstance(other, timedelta) else "end"
        return {"period": {"start": norm_time(start, zoned, warnings, where),
                           key: norm_time(other, zoned, warnings, where)}}
    if isinstance(value, timedelta):
        return norm_duration(value)
    if isinstance(value, datetime):
        if value.tzinfo is None:
            if zoned:
                if warnings is not None:
                    warnings.append(f"unresolved TZID at {where}")
                return {"unresolved": _wall(value)}
            return {"floating": _wall(value)}
        if zoned:
            return {"zoned": _utc(value), "local": _wall(value)}
        return {"utc": _utc(value)}
    if isinstance(value, date):
        return {"date": value.isoformat()}
    if isinstance(value, time):
        return {"time": value.strftime("%H:%M:%S") + ("Z" if value.tzinfo is not None else "")}
    raise TypeError(f"not a time value: {value!r}")


def time_sort_key(t):
    inner = t.get("period", {}).get("start", t) if "period" in t else t
    for k in ("zoned", "utc", "floating", "unresolved", "date", "time"):
        if k in inner:
            return (inner[k], json.dumps(t, sort_keys=True))
    return ("", json.dumps(t, sort_keys=True))


def norm_scheme(text):
    return _SCHEME.sub(lambda m: m.group(1).lower() + ":", str(text), count=1)


def norm_params(params):
    out = {}
    for key, value in params.items():
        name = key.upper()
        if name in ("TZID", "VALUE"):
            continue
        values = [str(v) for v in (value if isinstance(value, list) else [value])]
        if name in CAL_ADDRESS_PARAMS:
            values = [norm_scheme(v) for v in values]
        out[name] = values
    return out


def merge_params(items):
    out = {}
    for params in items:
        for k, vs in params.items():
            cur = out.setdefault(k, [])
            for v in vs:
                if v not in cur:
                    cur.append(v)
    return out


def norm_rrule(recur, warnings, where):
    out = {}
    for key, values in recur.items():
        name = key.upper()
        values = values if isinstance(values, list) else [values]
        if name == "UNTIL":
            out[name] = [norm_time(v, False, warnings, where) for v in values]
        else:
            out[name] = [str(v) for v in values]
    return out


def _known_property(name):
    from icalendar.prop import TypesFactory

    return name in TypesFactory.types_map and not name.startswith("X-")


def norm_value(name, prop, warnings, where):
    from icalendar import prop as p

    if not _known_property(name):
        return {"raw": prop.to_ical().decode("utf-8")}
    if isinstance(prop, p.vBroken):
        return {"broken": str(prop.to_ical().decode("utf-8"))}
    if isinstance(prop, (p.vDDDTypes, p.vDatetime, p.vDate, p.vDuration, p.vPeriod, p.vTime)):
        value = prop.dt if not isinstance(prop, p.vPeriod) else (prop.start, prop.duration if prop.by_duration else prop.end)
        return norm_time(value, "TZID" in prop.params, warnings, where)
    if isinstance(prop, p.vRecur):
        return norm_rrule(prop, warnings, where)
    if isinstance(prop, p.vCategory):
        return [str(c) for c in prop.cats]
    if isinstance(prop, p.vCalAddress):
        return norm_scheme(prop)
    if isinstance(prop, p.vGeo):
        return [float(prop.latitude), float(prop.longitude)]
    if isinstance(prop, p.vBoolean):
        return bool(prop)
    if isinstance(prop, p.vInt):
        return int(prop)
    if isinstance(prop, p.vFloat):
        return float(prop)
    if isinstance(prop, p.vUTCOffset):
        return {"utcOffset": int(prop.td.total_seconds())}
    if isinstance(prop, p.vBinary):
        return {"binary": prop.to_ical().decode("ascii")}
    if isinstance(prop, (p.vText, p.vUri, str)):
        return str(prop)
    return {"raw": prop.to_ical().decode("utf-8")}


def norm_props(component, drop, warnings, where):
    from icalendar import prop as p

    props = {}
    for key, raw in component.items():
        name = key.upper()
        if name in drop:
            continue
        occurrences = raw if isinstance(raw, list) else [raw]
        here = f"{where}.{name}"
        if name in ("EXDATE", "RDATE") and all(isinstance(o, p.vDDDLists) for o in occurrences):
            values = []
            for occ in occurrences:
                zoned = "TZID" in occ.params
                values += [norm_time(d.dt, zoned, warnings, here) for d in occ.dts]
            props[name] = {"params": merge_params(norm_params(o.params) for o in occurrences),
                           "value": sorted(values, key=time_sort_key)}
        elif name == "CATEGORIES" and all(isinstance(o, p.vCategory) for o in occurrences):
            props[name] = {"params": merge_params(norm_params(o.params) for o in occurrences),
                           "value": [str(c) for o in occurrences for c in o.cats]}
        else:
            items = [{"params": norm_params(getattr(o, "params", {})), "value": norm_value(name, o, warnings, here)}
                     for o in occurrences]
            props[name] = items[0] if len(items) == 1 else items
    return props


# Components -----------------------------------------------------------------------------


def norm_component(component, warnings, where):
    name = component.name.upper()
    drop = EVENT_DROP if name == "VEVENT" else set()
    here = f"{where}/{name}"
    return {"name": name, "props": norm_props(component, drop, warnings, here),
            "components": [norm_component(c, warnings, here) for c in component.subcomponents]}


def _recurrence_id(component, warnings, where):
    rid = component.get("RECURRENCE-ID")
    if rid is None:
        return None
    if isinstance(rid, list):
        rid = rid[0]
    return norm_time(rid.dt, "TZID" in rid.params, warnings, where)


def _available(component, warnings, where):
    start = component.get("DTSTART")
    out = {"props": norm_props(component, AVAILABLE_CONSUMED, warnings, where)}
    rrule = component.get("RRULE")
    if isinstance(rrule, list):
        out["props"]["RRULE"] = [{"params": {}, "value": norm_rrule(r, warnings, where)} for r in rrule]
        rrule = None
    if start is None:
        out.update({"days": [], "start": None, "end": None, "endDayOffset": None, "zone": None})
        return out
    s = start.dt
    rule = norm_rrule(rrule, warnings, where) if rrule is not None else {}
    freq = (rule.get("FREQ") or [None])[0]
    if "BYDAY" in rule:
        days = rule.pop("BYDAY")
    elif freq == "DAILY":
        days = list(WEEKDAYS)
    else:
        days = [WEEKDAYS[s.weekday()]]
    if freq == "WEEKLY":
        rule.pop("FREQ")
    out["days"] = sorted(set(days), key=lambda d: (WEEKDAYS.index(d[-2:]) if d[-2:] in WEEKDAYS else 9, d))
    if rule:
        out["rule"] = rule
    end_prop = component.get("DTEND")
    if end_prop is not None:
        e = end_prop.dt
    elif component.get("DURATION") is not None:
        dur = component.get("DURATION").dt
        sign, days_n, secs = getattr(dur, "nominal", None) or (1, dur.days, dur.seconds)
        e = s + timedelta(days=sign * days_n) if isinstance(s, datetime) else s + timedelta(days=sign * days_n)
        if isinstance(e, datetime) and e.tzinfo is not None:
            e = (e.astimezone(UTC) + timedelta(seconds=sign * secs)).astimezone(e.tzinfo)
        elif isinstance(e, datetime):
            e = e + timedelta(seconds=sign * secs)
    else:
        e = None
    if isinstance(s, datetime):
        out["start"] = s.strftime("%H:%M:%S")
        out["zone"] = ([int(t.astimezone(s.tzinfo).utcoffset().total_seconds()) for t in FINGERPRINT_AT]
                       if s.tzinfo is not None else None)
    else:
        out["start"] = None
        out["zone"] = None
    if isinstance(e, datetime):
        out["end"] = e.strftime("%H:%M:%S")
        sd = s.date() if isinstance(s, datetime) else s
        out["endDayOffset"] = (e.date() - sd).days
    else:
        out["end"] = None
        out["endDayOffset"] = None if e is None else (e - (s.date() if isinstance(s, datetime) else s)).days
    return out


def _canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def semantic(calendar, warnings, label):
    cal_drop = {"PRODID", "VERSION"}
    calscale = calendar.get("CALSCALE")
    if calscale is not None and str(calscale).upper() == "GREGORIAN":
        cal_drop.add("CALSCALE")
    form = {"calendar": norm_props(calendar, cal_drop, warnings, f"{label}:VCALENDAR"),
            "events": [], "components": [], "availability": []}
    counts = {"events": 0, "overrides": 0, "recurring": 0, "vtimezones": 0, "todos": 0, "journals": 0,
              "alarms": 0, "availability": 0, "available": 0, "other": 0}
    seen = {}
    for comp in calendar.subcomponents:
        name = comp.name.upper()
        if name == "VTIMEZONE":
            counts["vtimezones"] += 1
            continue
        counts["alarms"] += len(comp.walk("VALARM"))
        if name == "VEVENT":
            uid = str(comp.get("UID", ""))
            where = f"{label}:VEVENT[{uid}]"
            rid = _recurrence_id(comp, warnings, where)
            counts["events"] += 1
            counts["overrides"] += rid is not None
            counts["recurring"] += rid is None and ("RRULE" in comp or "RDATE" in comp)
            key = ("VEVENT", uid, _canon(rid))
            if key in seen:
                warnings.append(f"{label}: duplicate VEVENT key {uid} {_canon(rid)}")
            seen[key] = seen.get(key, 0) + 1
            form["events"].append({"uid": uid, "recurrenceId": rid,
                                   "props": norm_props(comp, EVENT_DROP, warnings, where),
                                   "components": [norm_component(c, warnings, where) for c in comp.subcomponents]})
        elif name == "VAVAILABILITY":
            counts["availability"] += 1
            where = f"{label}:VAVAILABILITY"
            avail, others = [], []
            for sub in comp.subcomponents:
                if sub.name.upper() == "AVAILABLE":
                    counts["available"] += 1
                    avail.append(_available(sub, warnings, where + "/AVAILABLE"))
                else:
                    others.append(norm_component(sub, warnings, where))
            form["availability"].append({"props": norm_props(comp, AVAILABILITY_DROP, warnings, where),
                                         "available": sorted(avail, key=_canon), "components": others})
        else:
            counts["todos"] += name == "VTODO"
            counts["journals"] += name == "VJOURNAL"
            counts["other"] += name not in ("VTODO", "VJOURNAL")
            uid = comp.get("UID")
            if uid is not None:
                rid = _recurrence_id(comp, warnings, f"{label}:{name}")
                key = f"{name}|{uid}" + (f"|{_canon(rid)}" if rid is not None else "")
            else:
                key = f"{name}|#"
            n = seen.get(key, 0)
            seen[key] = n + 1
            if uid is None or n:
                key = f"{key}{n}" if uid is None else f"{key}#{n}"
            entry = norm_component(comp, warnings, f"{label}")
            entry["key"] = key
            form["components"].append(entry)
    form["events"].sort(key=lambda e: (e["uid"], _canon(e["recurrenceId"])))
    form["components"].sort(key=lambda c: c["key"])
    form["availability"].sort(key=_canon)
    return form, counts


# Diffs ----------------------------------------------------------------------------------


def _show(value):
    text = _canon(value)
    return text if len(text) <= 160 else text[:157] + "..."


def _diff(a, b, path, out):
    if len(out) > MAX_DIFFS:
        return
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            if k not in b:
                out.append(f"{path}.{k}: missing in exported (original {_show(a[k])})")
            elif k not in a:
                out.append(f"{path}.{k}: unexpected in exported ({_show(b[k])})")
            else:
                _diff(a[k], b[k], f"{path}.{k}", out)
    elif isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            out.append(f"{path}: {len(a)} items in original, {len(b)} in exported: {_show(a)} != {_show(b)}")
            return
        for i, (x, y) in enumerate(zip(a, b)):
            _diff(x, y, f"{path}[{i}]", out)
    elif a != b or type(a) is not type(b):
        out.append(f"{path}: {_show(a)} != {_show(b)}")


def diff_forms(a, b):
    out = []
    _diff(a["calendar"], b["calendar"], "calendar", out)
    ea = {(e["uid"], _canon(e["recurrenceId"])): e for e in a["events"]}
    eb = {(e["uid"], _canon(e["recurrenceId"])): e for e in b["events"]}
    for key in sorted(set(ea) | set(eb)):
        label = f"event[{key[0]}" + ("" if key[1] == "null" else f" @ {key[1]}") + "]"
        if key not in eb:
            out.append(f"{label}: missing in exported")
        elif key not in ea:
            out.append(f"{label}: unexpected in exported")
        else:
            _diff({"props": ea[key]["props"], "components": ea[key]["components"]},
                  {"props": eb[key]["props"], "components": eb[key]["components"]}, label, out)
    ca = {c["key"]: c for c in a["components"]}
    cb = {c["key"]: c for c in b["components"]}
    for key in sorted(set(ca) | set(cb)):
        if key not in cb:
            out.append(f"component[{key}]: missing in exported")
        elif key not in ca:
            out.append(f"component[{key}]: unexpected in exported")
        else:
            _diff(ca[key], cb[key], f"component[{key}]", out)
    _diff(a["availability"], b["availability"], "availability", out)
    if len(out) > MAX_DIFFS:
        out = out[:MAX_DIFFS - 1] + [f"... more differences not shown"]
    return out


# VTIMEZONE check ------------------------------------------------------------------------


def _observance_transitions(vtz):
    from icalendar.cal.timezone import Timezone

    found = []
    for sub in vtz.walk():
        if sub is vtz or sub.name.upper() not in ("STANDARD", "DAYLIGHT"):
            continue
        _dst, trans = Timezone._extract_offsets(sub, sub.name)
        found += [(t.replace(tzinfo=None) - osfrom, osfrom, osto) for t, osfrom, osto, _n in trans]
    found.sort(key=lambda x: x[0])
    return found


def _fmt_offset(td):
    s = int(td.total_seconds())
    sign = "-" if s < 0 else "+"
    s = abs(s)
    return f"{sign}{s // 3600:02d}{s % 3600 // 60:02d}" + (f"{s % 60:02d}" if s % 60 else "")


def check_vtimezone(vtz, max_report=5):
    import zoneinfo

    tzid = str(vtz["TZID"])
    mismatches = []
    try:
        ref = base.zone(tzid)
    except (ValueError, zoneinfo.ZoneInfoNotFoundError):
        return [{"tzid": tzid, "reason": "TZID is not a zone in the pinned tzdb"}]
    times, info = vtz.get_transitions()
    trans = _observance_transitions(vtz)
    if not times or not trans:
        return [{"tzid": tzid, "reason": "VTIMEZONE has no observances"}]
    observances = [sub for sub in vtz.subcomponents if sub.name.upper() in ("STANDARD", "DAYLIGHT")]
    first_year = min(sub.DTSTART.year for sub in observances)
    last_year = max(first_year, LAST_ZONE_YEAR)
    onset = min(sub.DTSTART.replace(tzinfo=None) - sub.TZOFFSETFROM for sub in observances)
    lo, hi = max(onset, datetime(first_year, 1, 1)), datetime(last_year + 1, 1, 1)
    before_first = trans[0][1]

    def defined(u):
        i = bisect.bisect_right(times, u) - 1
        return info[i][0] if i >= 0 else before_first

    probes = set()
    for t in times:
        if lo <= t < hi:
            probes.add(t)
            if t - timedelta(seconds=1) >= lo:
                probes.add(t - timedelta(seconds=1))
    monthly = [datetime(y, m, d, 12) for y in range(first_year, last_year + 1) for m in range(1, 13) for d in (1, 15)]
    monthly = [u for u in monthly if u >= lo]
    probes.update(monthly)
    for u in sorted(probes):
        want = u.replace(tzinfo=UTC).astimezone(ref).utcoffset()
        got = defined(u)
        if got != want:
            mismatches.append({"tzid": tzid, "at": u.strftime("%Y-%m-%dT%H:%M:%SZ"), "source": "get_transitions",
                               "vtimezone": _fmt_offset(got), "tzdb": _fmt_offset(want)})
    try:
        tzinfo = vtz.to_tz(lookup_tzid=False)
    except Exception as exc:  # noqa: BLE001 - reported, not fatal
        mismatches.append({"tzid": tzid, "reason": f"to_tz failed: {exc}"})
        tzinfo = None
    if tzinfo is not None:
        for u in monthly:
            aware = u.replace(tzinfo=UTC)
            got = aware.astimezone(tzinfo).utcoffset()
            want = aware.astimezone(ref).utcoffset()
            if got != want:
                mismatches.append({"tzid": tzid, "at": u.strftime("%Y-%m-%dT%H:%M:%SZ"), "source": "to_tz",
                                   "vtimezone": _fmt_offset(got), "tzdb": _fmt_offset(want)})
    if len(mismatches) > max_report:
        total = len(mismatches)
        mismatches = mismatches[:max_report] + [{"tzid": tzid, "reason": f"{total - max_report} more mismatches"}]
    return mismatches


def check_zones(calendar):
    checked, mismatches = [], []
    for vtz in calendar.walk("VTIMEZONE"):
        checked.append(str(vtz["TZID"]))
        mismatches += check_vtimezone(vtz)
    return {"checked": checked, "mismatches": mismatches}


# Driver ---------------------------------------------------------------------------------


def compare_bytes(record_id, original, exported):
    warnings = []
    record = {"id": record_id, "match": False, "diffs": [], "semantic": None, "zones": None, "counts": None,
              "warnings": warnings}
    try:
        cal_a = parse(original, warnings, "original")
        form_a, counts = semantic(cal_a, warnings, "original")
    except Exception as exc:  # noqa: BLE001 - parse failures are results, not crashes
        record["diffs"] = [f"original: parse failed: {type(exc).__name__}: {exc}"]
        return record
    record["semantic"], record["counts"] = form_a, counts
    try:
        cal_b = parse(exported, warnings, "exported")
        form_b, _ = semantic(cal_b, warnings, "exported")
    except Exception as exc:  # noqa: BLE001
        record["diffs"] = [f"exported: parse failed: {type(exc).__name__}: {exc}"]
        return record
    record["zones"] = check_zones(cal_b)
    record["diffs"] = diff_forms(form_a, form_b)
    record["match"] = not record["diffs"] and not record["zones"]["mismatches"]
    return record


def compare_files(record_id, original_path, exported_path):
    with open(original_path, "rb") as fa, open(exported_path, "rb") as fb:
        return compare_bytes(record_id, fa.read(), fb.read())


def dumps(record):
    return json.dumps(record, sort_keys=True, separators=(",", ":"))


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--tzdir", required=True)
    parser.add_argument("--tzsha", required=True)
    parser.add_argument("input")
    parser.add_argument("output")
    args = parser.parse_args(argv)
    configure(args.tzdir, args.tzsha)
    with open(args.input, encoding="utf-8") as handle:
        jobs = [json.loads(line) for line in handle if line.strip()]
    with open(args.output, "w", encoding="utf-8", newline="\n") as handle:
        for job in jobs:
            handle.write(dumps(compare_files(job["id"], job["original"], job["exported"])) + "\n")


if __name__ == "__main__":
    main()
