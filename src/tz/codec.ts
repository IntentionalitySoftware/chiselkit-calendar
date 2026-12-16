export type ZoneType = { offset: number; dst: boolean; abbr: string };
export type ZoneData = {
  name: string;
  types: ZoneType[];
  transitions: number[];
  typeIndex: number[];
  footer: string;
};

export function decodeZone(name: string, encoded: string): ZoneData {
  const [types = "", indices = "", times = "", ...footer] = encoded.split("|");
  const transitions: number[] = [];
  let at = 0;
  if (times !== "") {
    for (const [i, part] of times.split(",").entries()) {
      at = i === 0 ? parseInt(part, 36) : at + parseInt(part, 36);
      transitions.push(at);
    }
  }
  return {
    name,
    types: types.split(",").map((entry) => {
      const [offset = "", dst = "", abbr = ""] = entry.split("/");
      return { offset: Number(offset), dst: dst === "1", abbr };
    }),
    transitions,
    typeIndex: Array.from(indices, (c) => parseInt(c, 36)),
    footer: footer.join("|"),
  };
}

export function encodeZone(zone: Omit<ZoneData, "name">): string {
  if (zone.types.length > 36) throw new Error("too many local time types for the compact encoding");
  for (const t of zone.types) if (/[,/|]/.test(t.abbr)) throw new Error(`unencodable abbreviation ${t.abbr}`);
  if (zone.footer.includes("|")) throw new Error("unencodable footer");
  const types = zone.types.map((t) => `${t.offset}/${t.dst ? 1 : 0}/${t.abbr}`).join(",");
  const indices = zone.typeIndex.map((i) => i.toString(36)).join("");
  const times = zone.transitions.map((t, i) => (i === 0 ? t : t - (zone.transitions[i - 1] as number)).toString(36)).join(",");
  return `${types}|${indices}|${times}|${zone.footer}`;
}
