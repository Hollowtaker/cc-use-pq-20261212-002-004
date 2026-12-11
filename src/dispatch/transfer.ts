import { readCertificate, verify } from "./certificate.js";
import { decodePack, CAPS } from "../container/pack.js";
import { openDesk, DESK_LIMITS, type Desk } from "../index/receipt-desk.js";

export interface LoadItem {
  bytes: Buffer;
  pack: number;
}

export interface Transfer {
  materials: LoadItem[];
  bytes: number;
}

export type Delivery =
  | { ready: true; transfer: Transfer }
  | { ready: false; reason: "invalid-certificate" | "not-enough-space" | "different-source" };

export function packageClaims(desk: Desk, claimed: unknown, actual: readonly Buffer[], cap: number): Delivery {
  if (!Number.isSafeInteger(cap) || cap <= 0) {
    throw new RangeError("invalid delivery budget");
  }
  if (actual.length > DESK_LIMITS.caps
      || actual.reduce((size, part) => size + part.length, 0) > DESK_LIMITS.bytes
      || actual.some(part => part.length > CAPS.bytes)) {
    throw new RangeError("delivery inputs exceed the archive budget");
  }
  if (!verify(desk, claimed).valid) {
    return { ready: false, reason: "invalid-certificate" };
  }
  const proof = readCertificate(claimed);
  const originals = new Map<number, Buffer>();
  const needed = new Map(proof.sourcePacks.map(item => [item.pack, item.digest]));
  for (const bytes of actual) {
    let decoded;
    try {
      decoded = decodePack(bytes);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      continue;
    }
    if (needed.get(decoded.pack) === decoded.digest && !originals.has(decoded.pack)) {
      originals.set(decoded.pack, bytes);
    }
  }
  if (originals.size !== needed.size) {
    return { ready: false, reason: "different-source" };
  }
  const materials: LoadItem[] = [];
  let bytes = 0;
  for (const pack of needed.keys()) {
    const original = originals.get(pack)!;
    bytes += original.length;
    if (bytes > cap) {
      return { ready: false, reason: "not-enough-space" };
    }
    materials.push({ pack, bytes: original });
  }
  if (!verify(openDesk(materials.map(item => item.bytes)), proof).valid) {
    return { ready: false, reason: "different-source" };
  }
  return { ready: true, transfer: { materials, bytes } };
}
