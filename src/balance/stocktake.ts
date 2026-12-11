import { type Direction, type Supply } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import { closeBook, type Blocker } from "./book.js";
import type { Selection } from "./permissions.js";
import type { MeterCoverage } from "./segments.js";
import type { Desk } from "../index/receipt-desk.js";

interface Mark {
  minute: number;
  changes: { water: Supply; direction: Direction; delta: number; evidence: Reference[] }[];
}

export interface StockLevel {
  minute: number;
  balance: number;
  changes: Mark["changes"];
}

function readingMarks(meters: MeterCoverage[]): Mark[] {
  const relevant = new Map<number, Mark["changes"]>();
  for (const meter of meters) {
    for (const entry of meter.segments) {
      if (entry.status !== "accepted" || entry.quantity === null || entry.water === null) {
        continue;
      }
      const updates = relevant.get(entry.end) ?? [];
      updates.push({
        water: entry.water,
        direction: entry.direction,
        delta: entry.direction === "intake" ? entry.quantity : -entry.quantity,
        evidence: entry.readings,
      });
      relevant.set(entry.end, updates);
    }
  }
  return Array.from(relevant.entries()).sort(([a], [b]) => a - b)
    .map(([minute, changes]) => ({ minute, changes }));
}

export type StockReport =
  | { usable: false; blockers: Blocker[] }
  | {
      usable: true;
      initial: number;
      closing: number;
      minimumRecorded: number;
      firstBelowZero: number | null;
      positions: StockLevel[];
    };

export function accountTimeline(desk: Desk, target: Selection): StockReport {
  const report = closeBook(desk, target);
  if (report.state !== "balanced" || report.opening === null || report.closing === null) {
    return { usable: false, blockers: report.blockers };
  }
  const marks = readingMarks(report.meters);
  let balance = report.opening;
  let minimumRecorded = balance;
  let firstBelowZero: number | null = null;
  const positions: StockLevel[] = [];
  for (const { minute, changes } of marks) {
    balance += changes.reduce((sum, item) => sum + item.delta, 0);
    minimumRecorded = Math.min(minimumRecorded, balance);
    if (balance < 0 && firstBelowZero === null) {
      firstBelowZero = minute;
    }
    positions.push({ minute, balance, changes });
  }
  return { usable: true, initial: report.opening, closing: report.closing,
    minimumRecorded, firstBelowZero, positions };
}
