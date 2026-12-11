import { periodNumber, siteId, type Purpose } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import type { Desk } from "./receipt-desk.js";

export interface Request {
  site: string;
  periods: number[];
}

export interface ReceiptIndex {
  source: number;
  identifier: string;
  digest: string;
  bytes: number;
  periods: number[];
  referenced: number;
  faults: number;
  selected: boolean;
}

export function retentionInventory(desk: Desk, request: Request) {
  siteId(request.site);
  if (!Array.isArray(request.periods) || request.periods.length > 60 || request.periods.length === 0) {
    throw new RangeError("review between one and 60 ledger periods");
  }
  const chosen = new Set(request.periods.map(period => periodNumber(period)));
  const packs = new Map<number, ReceiptIndex>();
  const seen = new Set<number>();
  for (const [id, capsule] of desk.capsules) {
    const periods = new Set<number>();
    let bytes = 0;
    let referenced = 0;
    for (const entry of capsule.items) {
      bytes += entry.bytes;
      if (entry.value.site === request.site) {
        periods.add(entry.value.period);
        if (chosen.has(entry.value.period)) {
          referenced++;
          seen.add(entry.value.period);
        }
      }
    }
    if (periods.size > 0) {
      packs.set(id, {
        source: id, identifier: request.site + "/" + id, digest: capsule.digest,
        bytes, periods: Array.from(periods).sort((a, b) => a - b), referenced,
        faults: capsule.faults.length, selected: referenced > 0,
      });
    }
  }
  return {
    site: request.site,
    capsules: Array.from(packs.values()),
    requested: Array.from(chosen).sort((a, b) => a - b),
    absent: Array.from(chosen).filter(period => !seen.has(period)).sort((a, b) => a - b),
  };
}

export interface MeterTrace {
  minute: number;
  reading: number;
  ref: Reference;
  direction: "intake" | "discharge";
}

export function meterHistory(desk: Desk, site: string, period: number, meter: string, purpose: Purpose): MeterTrace[] {
  siteId(site);
  siteId(meter);
  periodNumber(period);
  const rows: MeterTrace[] = [];
  for (const item of desk.sites.get(site)?.get(period) ?? []) {
    const entry = item.value;
    if (entry.kind === "counter" && entry.meter === meter && entry.purpose === purpose) {
      rows.push({ minute: entry.minute, reading: entry.value, ref: item.ref, direction: entry.direction });
    }
  }
  rows.sort((a, b) => a.minute - b.minute || a.ref.pack - b.ref.pack || a.ref.entry - b.ref.entry);
  return rows;
}
