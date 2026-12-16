import { decodeZone, type ZoneData } from "./codec.ts";
import { LINKS, TZDB_VERSION, ZONES } from "./tzdb.generated.ts";

export { TZDB_VERSION };

export type { ZoneData, ZoneType } from "./codec.ts";

const decoded = new Map<string, ZoneData>();

export function canonicalZoneName(name: string): string | undefined {
  if (Object.hasOwn(ZONES, name)) return name;
  return Object.hasOwn(LINKS, name) ? LINKS[name] : undefined;
}

export function zoneNames(): string[] {
  return Object.keys(ZONES);
}

export function linkNames(): string[] {
  return Object.keys(LINKS);
}

export function zoneData(name: string): ZoneData | undefined {
  const canonical = canonicalZoneName(name);
  if (canonical === undefined) return undefined;
  let data = decoded.get(canonical);
  if (!data) {
    data = decodeZone(canonical, ZONES[canonical] as string);
    decoded.set(canonical, data);
  }
  return data;
}
