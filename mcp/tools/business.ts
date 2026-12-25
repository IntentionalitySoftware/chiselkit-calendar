// The business-day tools: one per businessTime op (src/business.ts). work is the kit's WorkCalendar (its
// field is named calendar in the kit; here calendar is the stored calendar id, as in every other tool).
// With calendar, the op runs as the businessTime read on that calendar at an optional tx, so owner and
// holidayCals read its availability and stored holiday calendars; without it, the stateless function runs.
import { z } from "zod";
import type { Json } from "@chiselkit/brain";
import { Tx } from "../../contract/source.ts";
import { readCalendarAt } from "../../src/brain.ts";
import { BusinessQuery, WorkCalendar, businessTime, type BusinessOp } from "../../src/business.ts";
import { LIMITS } from "../../src/limits.ts";
import { failure, tool, type Tool } from "../registry.ts";
import { CalendarId } from "./calendar.ts";

const WORK = "work is the work calendar: zone, windows (default 09:00-17:00 outside the weekend), weekend (default SA, SU), holidays (YYYYMMDD or { date, name }), ics (holiday .ics overlays), and with calendar also owner (use that person's stored working hours) and holidayCals (stored sub-calendars as closures).";
const STORED = {
  calendar: CalendarId.optional().describe("A stored calendar: enables work.owner and work.holidayCals, and its zone is the default"),
  at: Tx.optional().describe("Read the stored calendar at this tx (default head)"),
  work: WorkCalendar.describe("The work calendar"),
};

function opSchema(op: BusinessOp) {
  const option = (BusinessQuery.options as unknown as z.ZodObject[]).find((o) => (o.shape.op as z.ZodLiteral).value === op)!;
  return option.omit({ op: true, calendar: true } as never).extend(STORED).strict() as unknown as z.ZodObject<{ [key: string]: z.ZodType<any> }>;
}

function businessTool(op: BusinessOp, name: string, title: string, description: string): Tool {
  return tool({
    name,
    title,
    description: `${description} ${WORK}`,
    input: opSchema(op),
    readOnly: true,
    refusal: "InvalidQuery",
    run: async (q, host) => {
      const { calendar, at, work, ...args } = q as { calendar?: string; at?: string; work: unknown; [key: string]: unknown };
      const query = { ...args, op, calendar: work } as { [key: string]: Json };
      if (calendar === undefined) {
        if (at !== undefined) return failure("InvalidQuery", "at reads a stored calendar; pass calendar too", { reason: "needsState", op });
        return businessTime(query as unknown as BusinessQuery);
      }
      return readCalendarAt(host.brain, host.context(calendar), { ...query, read: "businessTime", ...(at === undefined ? {} : { at }) });
    },
  });
}

const INSTANT = "Instants are CalTime text or epoch seconds; answers give local (work zone), utc and, with viewZone, view.";
export const businessTools: Tool[] = [
  businessTool("isBusinessDay", "is_business_day", "Is a business day", "Whether date (YYYYMMDD) is a business day, why (workday, weekend, holiday, nonWorkingDay), and its working seconds; a day with a partial closure still counts."),
  businessTool("addBusinessDays", "add_business_days", "Add business days", `Spreadsheet WORKDAY: the date days business days after (negative: before) date, never counting date itself; lists the holidays skipped. At most ${LIMITS.maxBusinessDays} days.`),
  businessTool("businessDaysBetween", "business_days_between", "Count business days", "Business days in [from, to) like numpy busday_count (negative when to is before from); inclusive: true counts both ends like NETWORKDAYS."),
  businessTool("nextBusinessInstant", "next_business_instant", "Next working instant", `instant itself when it is inside working time, else the start of the next working span. ${INSTANT}`),
  businessTool("previousBusinessInstant", "previous_business_instant", "Previous working instant", `instant itself when it is inside working time or at a span's end, else the end of the previous working span. ${INSTANT}`),
  businessTool("addWorkingTime", "add_working_time", "Add working time", `The instant duration (exact: PT16H, -PT30M; no days or weeks) of working time after instant, skipping nights, weekends and closures; a result on a span end stays there. ${INSTANT}`),
  businessTool("workingTimeBetween", "working_time_between", "Working time between", "Working seconds (and an RFC 5545 duration) in [from, to), negative when to is before from."),
  businessTool("workingSpans", "working_spans", "Working spans", `The working spans and closures in a window (at most ${LIMITS.maxWorkingSpansDays} days), with total working seconds. ${INSTANT}`),
];
