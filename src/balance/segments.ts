import type { Counter, Direction, PeriodStatement, Supply } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import { byKind, type Desk, type TypedItem } from "../index/receipt-desk.js";
import { approve, calibrate, type Selection } from "./permissions.js";

export type SegmentStatus =
  | "accepted" | "duplicate-conflict" | "different-register" | "counter-reversed"
  | "calibration-missing" | "calibration-conflict" | "approval-missing" | "approval-conflict"
  | "non-integral" | "over-approval-limit";

export interface Segment {
  meter: string;
  direction: Direction;
  start: number;
  end: number;
  water: Supply | null;
  quantity: number | null;
  status: SegmentStatus;
  readings: Reference[];
  calibration: Reference[];
  approval: Reference[];
}

interface Endpoint {
  minute: number;
  value: Counter;
  refs: Reference[];
  conflicted: boolean;
}

function combineReadings(items: TypedItem<"counter">[]): Endpoint[] {
  const ticks = new Map<number, Endpoint>();
  for (const { value, ref } of items) {
    const existing = ticks.get(value.minute);
    if (!existing) {
      ticks.set(value.minute, { minute: value.minute, value, refs: [ref], conflicted: false });
      continue;
    }
    existing.refs.push(ref);
    if (JSON.stringify(existing.value) !== JSON.stringify(value)) {
      existing.conflicted = true;
    }
  }
  return Array.from(ticks.values()).sort((a, b) => a.minute - b.minute);
}

function evaluateSegment(
  left: Endpoint,
  right: Endpoint,
  approvals: TypedItem<"approval">[],
  calibrations: TypedItem<"calibration">[],
): Segment {
  const actual: Segment = {
    meter: left.value.meter, direction: left.value.direction,
    start: left.minute, end: right.minute, water: null, quantity: null,
    status: "duplicate-conflict", readings: [...left.refs, ...right.refs], calibration: [], approval: [],
  };
  if (left.conflicted || right.conflicted) {
    return actual;
  }
  const a = left.value;
  const b = right.value;
  if (a.water !== b.water || a.calibration !== b.calibration || a.purpose !== b.purpose) {
    return { ...actual, status: "different-register" };
  }
  actual.water = a.water;
  if (b.value < a.value) {
    return { ...actual, status: "counter-reversed" };
  }
  const calibration = calibrate(calibrations, a.meter, a.calibration, a.direction, left.minute, right.minute);
  if (calibration.status !== "selected") {
    return { ...actual, calibration: calibration.sources, status: calibration.status === "missing" ? "calibration-missing" : "calibration-conflict" };
  }
  actual.calibration = calibration.authority.sources;
  const approval = approve(approvals, a.purpose, a.water, left.minute, right.minute);
  if (approval.status !== "selected") {
    return { ...actual, approval: approval.sources, status: approval.status === "missing" ? "approval-missing" : "approval-conflict" };
  }
  actual.approval = approval.authority.sources;
  const { numerator, denominator } = calibration.authority.value;
  const scaled = (b.value - a.value) * numerator;
  if (scaled % denominator !== 0) {
    return { ...actual, status: "non-integral" };
  }
  const quantity = scaled / denominator;
  if (quantity > approval.authority.value.maximum) {
    return { ...actual, status: "over-approval-limit" };
  }
  return { ...actual, quantity, status: "accepted" };
}

export interface MeterCoverage {
  meter: string;
  direction: Direction;
  startMatched: boolean;
  endMatched: boolean;
  segments: Segment[];
}

export function deriveSegments(desk: Desk, target: Selection, declaration: PeriodStatement): MeterCoverage[] {
  const { site, period, purpose } = target;
  const approvals = byKind(desk, site, period, "approval");
  const calibrations = byKind(desk, site, period, "calibration");
  const groups = new Map<string, TypedItem<"counter">[]>();
  for (const item of byKind(desk, site, period, "counter")) {
    const { value } = item;
    if (value.purpose !== purpose || value.minute < declaration.start || value.minute > declaration.end) {
      continue;
    }
    const key = value.meter + ":" + value.direction;
    const rows = groups.get(key) ?? [];
    rows.push(item);
    groups.set(key, rows);
  }
  return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b, "en")).map(([, group]) => {
    const endpoints = combineReadings(group);
    return {
      meter: endpoints[0].value.meter,
      direction: endpoints[0].value.direction,
      startMatched: endpoints[0].minute === declaration.start,
      endMatched: endpoints.at(-1)?.minute === declaration.end,
      segments: endpoints.slice(1).map((event, i) => evaluateSegment(endpoints[i], event, approvals, calibrations)),
    };
  });
}
