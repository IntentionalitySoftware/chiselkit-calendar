// Every tool the server registers. Another tool module adds its list here.
import type { Tool } from "../registry.ts";
import { businessTools } from "./business.ts";
import { calendarTools } from "./calendar.ts";

export const TOOLS: readonly Tool[] = [...calendarTools, ...businessTools];
