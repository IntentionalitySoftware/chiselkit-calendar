// Every tool the server registers. Another tool module (business days) adds its list here.
import type { Tool } from "../registry.ts";
import { calendarTools } from "./calendar.ts";

export const TOOLS: readonly Tool[] = [...calendarTools];
