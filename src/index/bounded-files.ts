import { open } from "node:fs/promises";
import { CAPS } from "../container/pack.js";
import { DESK_LIMITS } from "./receipt-desk.js";

export async function readBounded(path: string, maximum: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const { size, mtimeMs, ctimeMs, ino, dev, mode } = await file.stat();
    if ((mode & 0xf000) !== 0x8000 || size < 0 || size > maximum) {
      throw new RangeError("file exceeds byte budget: " + path);
    }
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const item = await file.read(bytes, offset, size - offset, offset);
      if (item.bytesRead === 0) {
        throw new RangeError("file shortened during read: " + path);
      }
      offset += item.bytesRead;
    }
    const status = await file.stat();
    if (status.size !== size || status.mtimeMs !== mtimeMs || status.ctimeMs !== ctimeMs
        || status.ino !== ino || status.dev !== dev) {
      throw new RangeError("file changed during read: " + path);
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export async function loadCapsules(paths: readonly string[]) {
  if (paths.length === 0 || paths.length > DESK_LIMITS.caps) {
    throw new RangeError("select at least one capsule and at most " + DESK_LIMITS.caps);
  }
  const result: Buffer[] = [];
  let remaining = DESK_LIMITS.bytes;
  for (const file of paths) {
    const bytes = await readBounded(file, Math.min(remaining, CAPS.bytes));
    remaining -= bytes.length;
    result.push(bytes);
  }
  return result;
}
