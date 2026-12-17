import type { Rrule } from "../../src/index.ts";

/** Test helper: RRULE text (RFC 5545 §3.3.10) to the structured state form. The .ics codec owns the production parser. */
export function rruleFromText(text: string): Rrule {
  const out: Record<string, unknown> = {};
  const ints = (v: string) => v.split(",").map(Number);
  for (const part of text.split(";").filter(Boolean)) {
    const [name = "", value = ""] = part.split("=");
    const key = name.toLowerCase();
    switch (key) {
      case "freq":
      case "wkst":
        out[key] = value;
        break;
      case "until":
        out[key] = value;
        break;
      case "count":
      case "interval":
        out[key] = Number(value);
        break;
      case "byday":
        out[key] = value.split(",");
        break;
      default:
        out[key] = ints(value);
    }
  }
  return out as Rrule;
}
