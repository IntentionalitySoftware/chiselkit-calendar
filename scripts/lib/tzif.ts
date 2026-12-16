export type TzifType = { offset: number; dst: boolean; abbr: string };
export type Tzif = { transitions: number[]; typeIndex: number[]; types: TzifType[]; footer: string };

export function parseTzif(bytes: Uint8Array): Tzif {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (from: number, to: number) => new TextDecoder("latin1").decode(bytes.subarray(from, to));
  const header = (at: number) => {
    if (text(at, at + 4) !== "TZif") throw new Error("not a TZif file");
    return {
      version: bytes[at + 4] ?? 0,
      isut: view.getUint32(at + 20),
      isstd: view.getUint32(at + 24),
      leap: view.getUint32(at + 28),
      time: view.getUint32(at + 32),
      type: view.getUint32(at + 36),
      chars: view.getUint32(at + 40),
    };
  };
  const v1 = header(0);
  if (v1.version < 0x32) throw new Error("TZif version 2 or later required");
  let at = 44 + v1.time * 5 + v1.type * 6 + v1.chars + v1.leap * 8 + v1.isstd + v1.isut;
  const h = header(at);
  at += 44;
  const transitions: number[] = [];
  for (let i = 0; i < h.time; i++) transitions.push(Number(view.getBigInt64(at + i * 8)));
  at += h.time * 8;
  const typeIndex = Array.from(bytes.subarray(at, at + h.time));
  at += h.time;
  const raw: [number, number, number][] = [];
  for (let i = 0; i < h.type; i++) raw.push([view.getInt32(at + i * 6), bytes[at + i * 6 + 4] ?? 0, bytes[at + i * 6 + 5] ?? 0]);
  at += h.type * 6;
  const chars = text(at, at + h.chars);
  at += h.chars + h.leap * 12 + h.isstd + h.isut;
  if (h.leap !== 0) throw new Error("leap-second TZif data is not supported");
  const tail = text(at, bytes.length);
  if (!tail.startsWith("\n") || !tail.endsWith("\n")) throw new Error("malformed TZif footer");
  const types = raw.map(([offset, dst, index]) => ({ offset, dst: dst === 1, abbr: chars.slice(index, chars.indexOf("\0", index)) }));
  return { transitions, typeIndex, types, footer: tail.slice(1, -1) };
}
