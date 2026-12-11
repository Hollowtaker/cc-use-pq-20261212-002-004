import type { Approval, Calibration, PeriodStatement, Purpose, Supply } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import { byKind, type Desk, type TypedItem } from "../index/receipt-desk.js";

export interface Selection {
  site: string;
  period: number;
  purpose: Purpose;
}

interface Authority<T> {
  value: T;
  sources: Reference[];
}

export type Decision<T> = { status: "selected"; authority: Authority<T> }
  | { status: "missing" | "conflict"; sources: Reference[] };

function same(a: object, b: object): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameAt<T extends Approval | Calibration | PeriodStatement>(
  candidates: { value: T; ref: Reference }[],
): Decision<T> {
  if (!candidates.length) {
    return { status: "missing", sources: [] };
  }
  const first = candidates[0].value;
  const evidence = candidates.map(item => item.ref);
  if (candidates.some(item => !same(item.value, first))) {
    return { status: "conflict", sources: evidence };
  }
  return { status: "selected", authority: { value: first, sources: evidence } };
}

export function statement(desk: Desk, target: Selection): Decision<PeriodStatement> {
  const rows = byKind(desk, target.site, target.period, "statement")
    .filter(item => item.value.purpose === target.purpose);
  return sameAt(rows);
}

function within(start: number, end: number, from: number, until: number): boolean {
  return from <= start && end <= until;
}

export function approve(
  rows: TypedItem<"approval">[],
  purpose: Purpose,
  water: Supply,
  start: number,
  end: number,
): Decision<Approval> {
  const candidates = rows.filter(({ value }) =>
    value.purpose === purpose && value.water === water
      && within(start, end, value.validFrom, value.validUntil));
  if (!candidates.length) {
    return { status: "missing", sources: [] };
  }
  const revision = candidates.reduce((maximum, item) => Math.max(maximum, item.value.revision), 0);
  const group = candidates.filter(item => item.value.revision === revision);
  return sameAt(group);
}

export function calibrate(
  rows: TypedItem<"calibration">[],
  meter: string,
  revision: number,
  direction: Calibration["direction"],
  start: number,
  end: number,
): Decision<Calibration> {
  const candidates = rows.filter(({ value }) => value.meter === meter
    && value.revision === revision && value.direction === direction
    && within(start, end, value.validFrom, value.validUntil));
  return sameAt(candidates);
}

export function authorityBreaks(
  rows: TypedItem<"approval">[],
  target: Selection,
  from: number,
  to: number,
): number[] {
  const marks = new Set([from, to]);
  for (const { value } of rows) {
    if (value.purpose === target.purpose) {
      if (value.validFrom > from && value.validFrom < to) {
        marks.add(value.validFrom);
      }
      if (value.validUntil > from && value.validUntil < to) {
        marks.add(value.validUntil);
      }
    }
  }
  return Array.from(marks).sort((a, b) => a - b);
}
