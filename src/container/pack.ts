import { createHash, timingSafeEqual } from "node:crypto";
import { kindCode, kindName, parseEntry, integer, type Entry } from "./model.js";

const TAG = Buffer.from("WLC3");
const TRAILER = Buffer.from("WDIR");
const HEADER = 16;
const FOOTER = 36;
const LOCATOR = 44;
export const CAPS = { bytes: 6 * 1024 * 1024, items: 1600, payload: 8192 } as const;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type Reference = {
  pack: number;
  entry: number;
  hash: string;
};

export interface Item {
  ref: Reference;
  offset: number;
  bytes: number;
  value: Entry;
}

export interface Fault {
  id: number;
  offset: number;
  error: "locator" | "overlap" | "payload-hash" | "payload-record";
}

export interface Capsule {
  pack: number;
  digest: string;
  items: Item[];
  faults: Fault[];
}

interface DirectoryRow {
  id: number;
  offset: number;
  bytes: number;
  type: number;
  sum: Buffer;
}

export function fingerprint(bytes: Uint8Array): Buffer {
  return createHash("sha256").update(bytes).digest();
}

export function encodePack(pack: number, entries: readonly Entry[]): Buffer {
  integer(pack, 1, 0xffffffff, "pack");
  if (entries.length > CAPS.items) {
    throw new RangeError("too many entries");
  }
  const payloads = entries.map(value => Buffer.from(JSON.stringify(parseEntry(value.kind, value)), "utf8"));
  const entriesBytes = payloads.reduce((total, payload) => total + payload.length, 0);
  const directoryAt = HEADER + entriesBytes;
  const size = directoryAt + LOCATOR * entries.length + FOOTER;
  if (size > CAPS.bytes) {
    throw new RangeError("capsule exceeds byte limit");
  }
  const buffer = Buffer.alloc(size);
  TAG.copy(buffer);
  buffer.writeUInt32LE(pack, 4);
  buffer.writeUInt32LE(directoryAt, 8);
  buffer.writeUInt32LE(entries.length, 12);
  let at = HEADER;
  for (const [index, bytes] of payloads.entries()) {
    if (bytes.length > CAPS.payload) {
      throw new RangeError("record exceeds byte limit");
    }
    bytes.copy(buffer, at);
    const handle = directoryAt + LOCATOR * index;
    buffer.writeUInt16LE(index + 1, handle);
    buffer.writeUInt8(kindCode(entries[index].kind), handle + 2);
    buffer.writeUInt32LE(at, handle + 4);
    buffer.writeUInt32LE(bytes.length, handle + 8);
    fingerprint(bytes).copy(buffer, handle + 12);
    at += bytes.length;
  }
  const footerStart = size - FOOTER;
  TRAILER.copy(buffer, footerStart);
  fingerprint(buffer.subarray(directoryAt, footerStart)).copy(buffer, footerStart + 4);
  return buffer;
}

function checkPack(buffer: Buffer) {
  if (buffer.length < HEADER + FOOTER || buffer.length > CAPS.bytes || !buffer.subarray(0, 4).equals(TAG)) {
    throw new RangeError("unrecognised capsule header");
  }
  const pack = integer(buffer.readUInt32LE(4), 1, 0xffffffff, "pack");
  const start = buffer.readUInt32LE(8);
  const count = buffer.readUInt32LE(12);
  const end = buffer.length - FOOTER;
  if (start < HEADER || start > end || count > CAPS.items || end - start !== count * LOCATOR) {
    throw new RangeError("directory lies outside capsule");
  }
  if (!buffer.subarray(end, end + 4).equals(TRAILER)
      || !timingSafeEqual(fingerprint(buffer.subarray(start, end)), buffer.subarray(end + 4))) {
    throw new RangeError("unverified capsule directory");
  }
  return { pack, start, count };
}

function readDirectory(buffer: Buffer, start: number, count: number, faults: Fault[]): DirectoryRow[] {
  const known = new Set<number>();
  const rows: DirectoryRow[] = [];
  for (let i = 0; i < count; i++) {
    const handle = start + i * LOCATOR;
    const id = buffer.readUInt16LE(handle);
    const type = buffer.readUInt8(handle + 2);
    const flags = buffer.readUInt8(handle + 3);
    const offset = buffer.readUInt32LE(handle + 4);
    const bytes = buffer.readUInt32LE(handle + 8);
    if (id === 0 || known.has(id)) {
      throw new RangeError("duplicate or absent directory identifier");
    }
    known.add(id);
    if (flags !== 0 || offset < HEADER || offset >= start || bytes < 1
        || bytes > CAPS.payload || bytes > start - offset) {
      faults.push({ id, offset, error: "locator" });
    } else {
      rows.push({ id, offset, bytes, type, sum: buffer.subarray(handle + 12, handle + LOCATOR) });
    }
  }
  return rows;
}

function overlapping(rows: DirectoryRow[]): Set<number> {
  const ordered = rows.toSorted((a, b) => a.offset - b.offset || a.id - b.id);
  const ids = new Set<number>();
  let furthest: DirectoryRow | undefined;
  for (const row of ordered) {
    if (furthest && row.offset < furthest.offset + furthest.bytes) {
      ids.add(furthest.id);
      ids.add(row.id);
    }
    if (!furthest || row.offset + row.bytes > furthest.offset + furthest.bytes) {
      furthest = row;
    }
  }
  return ids;
}

export function decodePack(buffer: Buffer): Capsule {
  const { pack, start, count } = checkPack(buffer);
  const items: Item[] = [];
  const faults: Fault[] = [];
  const rows = readDirectory(buffer, start, count, faults);
  const conflicted = overlapping(rows);
  for (const row of rows) {
    const { id, offset, bytes } = row;
    if (conflicted.has(id)) {
      faults.push({ id, offset, error: "overlap" });
      continue;
    }
    const payload = buffer.subarray(offset, offset + bytes);
    if (!timingSafeEqual(fingerprint(payload), row.sum)) {
      faults.push({ id, offset, error: "payload-hash" });
      continue;
    }
    try {
      const kind = kindName(row.type);
      const value = parseEntry(kind, JSON.parse(utf8.decode(payload)));
      if (!Buffer.from(JSON.stringify(value), "utf8").equals(payload)) {
        throw new RangeError("non-canonical capsule record");
      }
      items.push({ ref: { pack, entry: id, hash: row.sum.toString("hex") }, offset, bytes, value });
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError)) {
        throw error;
      }
      faults.push({ id, offset, error: "payload-record" });
    }
  }
  items.sort((a, b) => a.ref.entry - b.ref.entry);
  faults.sort((a, b) => a.id - b.id);
  return { pack, digest: fingerprint(buffer).toString("hex"), items, faults };
}
