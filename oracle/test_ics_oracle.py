"""Self-tests for the semantic .ics oracle and the vectors/ics corpus.

Run: uv run --project oracle --frozen --quiet python -I oracle/test_ics_oracle.py TZDIR TZSHA
"""

import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CORPUS = os.path.join(ROOT, "vectors", "ics")
spec = importlib.util.spec_from_file_location("ics_oracle", os.path.join(HERE, "ics_oracle.py"))
ics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ics)

UTC = timezone.utc
TZ_ARGS = {}

# Non-IANA TZIDs in the corpus and the IANA zone whose rules they encode over 2025-2028.
EQUIVALENT = {
    "Central Standard Time": "America/Chicago",
    "Eastern Standard Time": "America/New_York",
    "W. Europe Standard Time": "Europe/Berlin",
    "GMT Standard Time": "Europe/London",
    "India Standard Time": "Asia/Kolkata",
    "Tokyo Standard Time": "Asia/Tokyo",
    "AUS Eastern Standard Time": "Australia/Sydney",
    "Pacific Standard Time": "America/Los_Angeles",
    "Customized Time Zone": "America/Denver",
    "tzone://Microsoft/Utc": "Etc/UTC",
    "(UTC-08:00) Pacific Time (US & Canada)": "America/Los_Angeles",
    "Singapore Standard Time": "Asia/Singapore",
    "/mozilla.org/20070129_1/Europe/Berlin": "Europe/Berlin",
}
DATETIME_PROPS = ("DTSTART", "DTEND", "RECURRENCE-ID", "DUE", "EXDATE", "RDATE")
_TZID_PARAM = re.compile(r'(;TZID=)("[^"]*"|[^;:]*)', re.IGNORECASE)


def corpus_files():
    return sorted(f for f in os.listdir(CORPUS) if f.endswith(".ics"))


def read(name):
    with open(os.path.join(CORPUS, name), "rb") as handle:
        return handle.read()


def logical_lines(data):
    return re.split(r"\r?\n", ics.lenient_quote(ics.unfold(data)).decode("utf-8-sig"))


def rebuild(lines):
    return ("\r\n".join(line for line in lines if line) + "\r\n").encode("utf-8")


def _offset_text(td):
    seconds = int(td.total_seconds())
    sign, seconds = ("-" if seconds < 0 else "+"), abs(seconds)
    return f"{sign}{seconds // 3600:02d}{seconds % 3600 // 60:02d}" + (f"{seconds % 60:02d}" if seconds % 60 else "")


def tzdb_transitions(tzid, start, end):
    """[(first UTC instant of the new state, previous state, new state)] with state (offset, dst, name)."""
    zone = ics.base.zone(tzid)

    def state(u):
        local = u.replace(tzinfo=UTC).astimezone(zone)
        return local.utcoffset(), bool(local.dst()), local.tzname()

    found, u, prev = [], start, state(start)
    while u < end:
        nxt = u + timedelta(hours=1)
        cur = state(nxt)
        if cur != prev:
            lo, hi = u, nxt
            while hi - lo > timedelta(seconds=1):
                mid = lo + timedelta(seconds=(hi - lo).total_seconds() // 2)
                lo, hi = (mid, hi) if state(mid) == prev else (lo, mid)
            found.append((hi, prev, cur))
        u, prev = nxt, cur
    return state(start), found


def vtimezone_lines(tzid, start=datetime(2020, 1, 1), end=datetime(2031, 1, 1)):
    """An exporter-shaped VTIMEZONE built from the pinned tzdb: one observance per (from, to, dst, name)
    with DTSTART at the onset in the prior offset and RDATEs for later onsets (RFC 5545 3.6.5)."""
    first, found = tzdb_transitions(tzid, start, end)
    onsets = {(first[0], first[0], first[1], first[2]): [start + first[0]]}
    for instant, prev, cur in found:
        onsets.setdefault((prev[0], cur[0], cur[1], cur[2]), []).append(instant + prev[0])
    lines = ["BEGIN:VTIMEZONE", "TZID:" + tzid]
    for (frm, to, dst, name), starts in onsets.items():
        kind = "DAYLIGHT" if dst else "STANDARD"
        lines += ["BEGIN:" + kind, "DTSTART:" + starts[0].strftime("%Y%m%dT%H%M%S"),
                  "TZOFFSETFROM:" + _offset_text(frm), "TZOFFSETTO:" + _offset_text(to), "TZNAME:" + name]
        lines += ["RDATE:" + s.strftime("%Y%m%dT%H%M%S") for s in starts[1:]]
        lines.append("END:" + kind)
    return lines + ["END:VTIMEZONE"]


def simulate_export(data, mapping=None, only=None):
    """Mimic the exporter: rewrite TZIDs to IANA names and regenerate every VTIMEZONE from tzdb.

    With ``only``, rewrite just that TZID and keep every other VTIMEZONE verbatim.
    """
    mapping = EQUIVALENT if mapping is None else mapping
    out, used, in_tz, block = [], [], False, []

    def swap(m):
        name = m.group(2)[1:-1] if m.group(2).startswith('"') else m.group(2)
        if only is not None and name != only:
            return m.group(0)
        iana = mapping.get(name, name)
        if iana not in used:
            used.append(iana)
        return m.group(1) + iana

    for line in logical_lines(data):
        upper = line.upper()
        if upper == "BEGIN:VTIMEZONE":
            in_tz, block = True, [line]
            continue
        if in_tz:
            block.append(line)
            if upper == "END:VTIMEZONE":
                in_tz = False
                tzid = next(item.split(":", 1)[1] for item in block if item.upper().startswith("TZID:"))
                if only is not None and tzid != only:
                    out.extend(block)
            continue
        out.append(_TZID_PARAM.sub(swap, line))
    first = next(i for i, line in enumerate(out) if i > 0 and line.upper().startswith("BEGIN:"))
    generated = [line for tzid in used for line in vtimezone_lines(tzid)]
    return rebuild(out[:first] + generated + out[first:])


def edit_lines(data, fn):
    """Apply fn(line, stack) -> line to every property line, tracking the component stack."""
    stack, out = [], []
    for line in logical_lines(data):
        upper = line.upper()
        if upper.startswith("BEGIN:"):
            stack.append(upper[6:])
            out.append(line)
        elif upper.startswith("END:"):
            stack.pop()
            out.append(line)
        else:
            out.append(fn(line, stack))
    return rebuild(out)


def compare(original, exported):
    return ics.compare_bytes("t", original, exported)


class Corpus(unittest.TestCase):
    def test_manifest_covers_every_file(self):
        with open(os.path.join(CORPUS, "manifest.json"), encoding="utf-8") as handle:
            manifest = json.load(handle)
        self.assertEqual(sorted(entry["file"] for entry in manifest["files"]), corpus_files())
        for entry in manifest["files"]:
            with self.subTest(entry["file"]):
                self.assertIs(entry["synthetic"], True)
                self.assertIs(entry["real"], False)
                data = read(entry["file"])
                self.assertLess(len(data), 60 * 1024)
                crlf = data.count(b"\r\n")
                bare_lf = data.count(b"\n") - crlf
                self.assertEqual(entry["lineEndings"], "LF" if crlf == 0 else "CRLF")
                self.assertEqual(bare_lf if crlf else crlf, 0, "mixed line endings")
                self.assertEqual(data.endswith(b"\n"), entry.get("finalNewline", True))

    def test_raw_bytes_parse_with_icalendar(self):
        import icalendar

        for name in corpus_files():
            with self.subTest(name):
                self.assertEqual(icalendar.Calendar.from_ical(read(name)).name, "VCALENDAR")

    def test_byte_level_folds_need_pre_unfolding(self):
        import icalendar

        raw = icalendar.Calendar.from_ical(read("google.ics"))
        self.assertTrue(any("\ufffd" in str(e.get("DESCRIPTION", "")) for e in raw.walk("VEVENT")))
        text = json.dumps(compare(read("google.ics"), read("google.ics"))["semantic"], ensure_ascii=False)
        self.assertNotIn("\ufffd", text)
        self.assertIn("日本語チームからの参加者もいます", text)

    def test_every_tzid_resolves(self):
        for name in corpus_files():
            cal = ics.parse(read(name), [], name)
            for comp in cal.walk():
                for prop in DATETIME_PROPS:
                    values = comp.get(prop)
                    for v in values if isinstance(values, list) else [values]:
                        if v is None or "TZID" not in v.params:
                            continue
                        for dt in ([d.dt for d in v.dts] if hasattr(v, "dts") else [v.dt]):
                            dt = dt[0] if isinstance(dt, tuple) else dt
                            with self.subTest(file=name, tzid=v.params["TZID"], prop=prop):
                                self.assertIsInstance(dt, datetime)
                                self.assertIsNotNone(dt.tzinfo)

    def test_non_iana_zones_match_their_iana_equivalent(self):
        """icalendar resolves each Windows/custom TZID, via its VTIMEZONE, to its IANA twin's offsets."""
        start, end = datetime(2025, 1, 1, tzinfo=UTC), datetime(2029, 1, 1, tzinfo=UTC)
        seen = set()
        for name in corpus_files():
            cal = ics.parse(read(name), [], name)
            for comp in cal.walk("VEVENT"):
                v = comp.get("DTSTART")
                tzid = v.params.get("TZID") if v is not None else None
                if tzid not in EQUIVALENT or (name, tzid) in seen:
                    continue
                seen.add((name, tzid))
                resolved, ref = v.dt.tzinfo, ics.base.zone(EQUIVALENT[tzid])
                with self.subTest(file=name, tzid=tzid):
                    self.assertIsNone(getattr(resolved, "key", None), "expected the VTIMEZONE definition")
                    _first, found = tzdb_transitions(EQUIVALENT[tzid], start.replace(tzinfo=None),
                                                     end.replace(tzinfo=None))
                    probes = [start + timedelta(hours=6 * i) for i in range(4 * 366 * 4)]
                    probes += [p.replace(tzinfo=UTC) + d for p, _a, _b in found for d in (timedelta(0), timedelta(seconds=-1))]
                    for probe in probes:
                        self.assertEqual(probe.astimezone(resolved).utcoffset(),
                                         probe.astimezone(ref).utcoffset(), probe)
        self.assertEqual({tzid for _f, tzid in seen}, set(EQUIVALENT))


class Oracle(unittest.TestCase):
    def assertSemanticMatch(self, record):
        self.assertEqual(record["diffs"], [])

    def test_identity_is_a_semantic_match(self):
        for name in corpus_files():
            with self.subTest(name):
                record = compare(read(name), read(name))
                self.assertSemanticMatch(record)
                self.assertEqual(record["warnings"], [])

    def test_simulated_export_matches_including_zones(self):
        for name in corpus_files():
            with self.subTest(name):
                record = compare(read(name), simulate_export(read(name)))
                self.assertTrue(record["match"], (record["diffs"], record["zones"]["mismatches"]))
                self.assertTrue(record["zones"]["checked"])

    def test_windows_tzid_renamed_to_iana(self):
        cases = [("outlook-desktop.ics", "W. Europe Standard Time"), ("outlook-web.ics", "Customized Time Zone"),
                 ("outlook-web.ics", "(UTC-08:00) Pacific Time (US & Canada)"),
                 ("edge-cases.ics", "/mozilla.org/20070129_1/Europe/Berlin")]
        for name, tzid in cases:
            with self.subTest(file=name, tzid=tzid):
                exported = simulate_export(read(name), only=tzid)
                self.assertNotIn(tzid.encode(), exported)
                record = compare(read(name), exported)
                self.assertSemanticMatch(record)
                iana = EQUIVALENT[tzid]
                self.assertIn(iana, record["zones"]["checked"])
                self.assertEqual([m for m in record["zones"]["mismatches"] if m["tzid"] == iana], [])

    def test_summary_change_is_a_mismatch(self):
        for name in corpus_files():
            with self.subTest(name):
                done = []

                def change(line, stack):
                    if not done and line.upper().startswith("SUMMARY"):
                        done.append(line)
                        return line + " (edited)"
                    return line

                record = compare(read(name), edit_lines(read(name), change))
                self.assertTrue(done)
                self.assertFalse(record["match"])
                self.assertTrue(any("SUMMARY" in d for d in record["diffs"]), record["diffs"])

    def test_dtstamp_change_is_ignored_where_documented(self):
        def change(kinds):
            def fn(line, stack):
                if line.upper().startswith("DTSTAMP") and stack and stack[-1] in kinds:
                    return "DTSTAMP:20991231T235959Z"
                return line
            return fn

        for name in corpus_files():
            with self.subTest(name):
                exported = edit_lines(read(name), change({"VEVENT", "VAVAILABILITY", "AVAILABLE"}))
                self.assertNotEqual(exported, rebuild(logical_lines(read(name))))
                self.assertSemanticMatch(compare(read(name), exported))
        record = compare(read("edge-cases.ics"), edit_lines(read("edge-cases.ics"), change({"VTODO"})))
        self.assertTrue(any("DTSTAMP" in d for d in record["diffs"]), record["diffs"])

    def test_refolding_and_line_endings_do_not_matter(self):
        for name in corpus_files():
            with self.subTest(name):
                flat = rebuild(logical_lines(read(name)))
                self.assertSemanticMatch(compare(read(name), flat))
                self.assertSemanticMatch(compare(read(name), flat.replace(b"\r\n", b"\n")))

    def test_nominal_and_exact_durations_differ(self):
        data = read("edge-cases.ics")
        exported = data.replace(b"DURATION:P1D\n", b"DURATION:PT24H\n")
        self.assertNotEqual(exported, data)
        record = compare(data, exported)
        self.assertTrue(any("duration-p1d@example.org" in d and "DURATION" in d for d in record["diffs"]),
                        record["diffs"])

    def test_wall_time_change_in_windows_zone_is_a_mismatch(self):
        data = read("outlook-desktop.ics")
        exported = data.replace(b'"W. Europe Standard Time":20270112T100000',
                                b'"W. Europe Standard Time":20270112T110000')
        self.assertNotEqual(exported, data)
        record = compare(data, exported)
        self.assertTrue(any(".DTSTART.value.zoned" in d for d in record["diffs"]), record["diffs"])

    def test_param_order_scheme_case_and_exdate_split(self):
        data = read("edge-crlf.ics")
        exported = (data.replace(b'ATTENDEE;CN="Lee, Sam: Ops; On-call";ROLE=CHAIR:MAILTO:',
                                 b'ATTENDEE;ROLE=CHAIR;CN="Lee, Sam: Ops; On-call":mailto:')
                    .replace(b"EXDATE;TZID=America/New_York:20270316T090000,20270318T090000",
                             b"EXDATE;TZID=America/New_York:20270318T090000\r\n"
                             b"EXDATE;TZID=America/New_York:20270316T090000"))
        self.assertEqual(exported.count(b"EXDATE"), 2)
        self.assertNotIn(b"MAILTO:", exported)
        self.assertSemanticMatch(compare(data, exported))

    def test_availability_reanchored_dates_match_and_times_do_not(self):
        data = read("availability.ics")

        def reanchor(line, stack):
            upper = line.upper()
            if stack and stack[-1] == "AVAILABLE" and upper.startswith(("DTSTART", "DTEND")):
                prefix, value = line.rsplit(":", 1)
                moved = datetime.strptime(value, "%Y%m%dT%H%M%S") + timedelta(days=7)
                return prefix + ":" + moved.strftime("%Y%m%dT%H%M%S")
            if stack and stack[-1] in ("AVAILABLE", "VAVAILABILITY") and upper.startswith("UID:"):
                return line + "-regenerated"
            return line

        self.assertSemanticMatch(compare(data, edit_lines(data, reanchor)))
        record = compare(data, data.replace(b"20270301T173000", b"20270301T180000"))
        self.assertTrue(any(d.startswith("availability") for d in record["diffs"]), record["diffs"])

    def test_vendor_vtimezone_history_is_flagged(self):
        """Google's 1970-based America/Chicago rules disagree with tzdb before 2007."""
        record = compare(read("google.ics"), read("google.ics"))
        self.assertFalse(record["match"])
        self.assertEqual(record["diffs"], [])
        first = record["zones"]["mismatches"][0]
        self.assertEqual((first["tzid"], first["at"][:4]), ("America/Chicago", "1970"))

    def test_non_iana_tzid_in_export_is_flagged(self):
        record = compare(read("outlook-web.ics"), read("outlook-web.ics"))
        reasons = {m["tzid"]: m.get("reason") for m in record["zones"]["mismatches"]}
        self.assertEqual(reasons["Customized Time Zone"], "TZID is not a zone in the pinned tzdb")

    def test_icalendar_from_tzinfo_vtimezone_is_flagged(self):
        """Timezone.from_tzinfo() puts DTSTART at the post-transition wall time (quirk 7)."""
        from icalendar import Timezone

        tz = Timezone.from_tzinfo(ics.base.zone("America/New_York"), "America/New_York",
                                  first_date=date(2020, 1, 1), last_date=date(2031, 1, 1))
        mismatches = ics.check_vtimezone(tz)
        self.assertEqual((mismatches[0]["at"], mismatches[0]["vtimezone"], mismatches[0]["tzdb"]),
                         ("2020-03-08T07:59:59Z", "-0500", "-0400"))
        self.assertEqual(ics.check_vtimezone(Timezone.from_ical("\r\n".join(vtimezone_lines("America/New_York")))), [])

    def test_lenient_quoting_is_narrow(self):
        self.assertEqual(ics.lenient_quote(b"DTSTART;TZID=tzone://Microsoft/Utc:20270702T160000"),
                         b'DTSTART;TZID="tzone://Microsoft/Utc":20270702T160000')
        for line in (b'DTSTART;TZID="tzone://Microsoft/Utc":20270702T160000',
                     b"URL:https://example.org/a;b",
                     b"ATTENDEE;CN=Pat:mailto:pat@example.org",
                     b"X-A;X-B=a:b://c:d"):
            self.assertEqual(ics.lenient_quote(line), line)
        self.assertEqual(ics.lenient_quote(b"X-A;X-B=http://a,b,c://d;Y=z:v"),
                         b'X-A;X-B="http://a",b,"c://d";Y=z:v')

    def test_tampered_tzdb_vtimezone_is_flagged(self):
        data = read("edge-crlf.ics")
        lines = logical_lines(simulate_export(data))
        i = next(i for i, line in enumerate(lines) if line == "TZOFFSETTO:-0400")
        lines[i] = "TZOFFSETTO:-0300"
        record = compare(data, rebuild(lines))
        self.assertFalse(record["match"])
        self.assertTrue(any(m["tzid"] == "America/New_York" and "at" in m for m in record["zones"]["mismatches"]))

    def test_unparseable_export_is_a_result_not_a_crash(self):
        record = compare(read("apple.ics"), b"BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n")
        self.assertFalse(record["match"])
        self.assertTrue(record["diffs"][0].startswith("exported: parse failed"), record["diffs"])

    def test_cli_writes_one_sorted_json_line_per_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            exported = os.path.join(tmp, "apple-export.ics")
            with open(exported, "wb") as handle:
                handle.write(simulate_export(read("apple.ics")))
            jobs = os.path.join(tmp, "in.jsonl")
            with open(jobs, "w", encoding="utf-8") as handle:
                handle.write(json.dumps({"id": "apple", "original": os.path.join(CORPUS, "apple.ics"),
                                         "exported": exported}) + "\n")
            out = os.path.join(tmp, "out.jsonl")
            ics.main(["--tzdir", TZ_ARGS["dir"], "--tzsha", TZ_ARGS["sha"], jobs, out])
            with open(out, encoding="utf-8") as handle:
                lines = handle.read().splitlines()
        self.assertEqual(len(lines), 1)
        record = json.loads(lines[0])
        self.assertEqual(lines[0], json.dumps(record, sort_keys=True, separators=(",", ":")))
        self.assertEqual(record["id"], "apple")
        self.assertTrue(record["match"], record["diffs"])
        self.assertEqual(record["counts"]["events"], 12)

    def test_bundled_tzdata_is_blocked(self):
        with self.assertRaises(ModuleNotFoundError):
            import tzdata  # noqa: F401


if __name__ == "__main__":
    TZ_ARGS.update(dir=sys.argv[1], sha=sys.argv[2])
    ics.configure(sys.argv[1], sys.argv[2])
    unittest.main(argv=sys.argv[:1], verbosity=1)
