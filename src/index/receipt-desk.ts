import { decodePack, type Capsule, type Item } from "../container/pack.js";
import type { Entry, Kind } from "../container/model.js";

export const DESK_LIMITS = { caps: 40, bytes: 20 * 1024 * 1024, entries: 16_000 };

export interface IntakeFailure {
  file: number;
  pack?: number;
  code: "unreadable" | "conflicting-capsules";
  explanation: string;
}

export interface Desk {
  capsules: Map<number, Capsule>;
  copies: Map<number, number>;
  failures: IntakeFailure[];
  sites: Map<string, Map<number, Item[]>>;
}

export function openDesk(volumes: readonly Buffer[]): Desk {
  if (volumes.length > DESK_LIMITS.caps
      || volumes.reduce((n, volume) => n + volume.length, 0) > DESK_LIMITS.bytes) {
    throw new RangeError("intake desk exceeds volume budget");
  }
  const candidates = new Map<number, { file: number; capsule: Capsule }[]>();
  const desk: Desk = { capsules: new Map(), copies: new Map(), failures: [], sites: new Map() };
  for (const [file, volume] of volumes.entries()) {
    try {
      const capsule = decodePack(volume);
      const matches = candidates.get(capsule.pack) ?? [];
      matches.push({ file, capsule });
      candidates.set(capsule.pack, matches);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      desk.failures.push({ file, code: "unreadable", explanation: error.message });
    }
  }
  let items = 0;
  for (const id of Array.from(candidates.keys()).sort((a, b) => a - b)) {
    const copies = candidates.get(id)!;
    const first = copies[0].capsule;
    if (copies.some(copy => copy.capsule.digest !== first.digest)) {
      for (const { file } of copies) {
        desk.failures.push({
          file, pack: id, code: "conflicting-capsules", explanation: "one number has independent originals",
        });
      }
      continue;
    }
    items += first.items.length;
    if (items > DESK_LIMITS.entries) {
      throw new RangeError("too many usable entries at the intake desk");
    }
    desk.capsules.set(id, first);
    desk.copies.set(id, copies.length - 1);
    for (const item of first.items) {
      const { site, period } = item.value;
      let books = desk.sites.get(site);
      if (!books) {
        books = new Map();
        desk.sites.set(site, books);
      }
      let batch = books.get(period);
      if (!batch) {
        batch = [];
        books.set(period, batch);
      }
      batch.push(item);
    }
  }
  desk.failures.sort((a, b) => a.file - b.file);
  return desk;
}

export type TypedItem<K extends Kind> = Omit<Item, "value"> & {
  value: Extract<Entry, { kind: K }>;
};

export function byKind<K extends Kind>(desk: Desk, site: string, period: number, kind: K): TypedItem<K>[] {
  return (desk.sites.get(site)?.get(period) ?? []).filter((item): item is TypedItem<K> => item.value.kind === kind);
}

export function inventory(desk: Desk) {
  return {
    sites: Array.from(desk.sites.entries()).sort(([a], [b]) => a.localeCompare(b, "en"))
      .map(([site, books]) => ({ site, periods: Array.from(books.keys()).sort((a, b) => a - b) })),
    capsules: Array.from(desk.capsules.values(), capsule => ({
      id: capsule.pack, hash: capsule.digest, usable: capsule.items.length, faults: capsule.faults,
      copies: desk.copies.get(capsule.pack) ?? 0,
    })),
    failures: desk.failures,
  };
}
