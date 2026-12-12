import type { Counter, Direction, PeriodStatement, Supply } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import { byKind, type Desk, type TypedItem } from "../index/receipt-desk.js";
import { approve, calibrate, type Selection } from "./permissions.js";
import { resolveBoundary, type CarryEdge, type EdgeResolution } from "./carryover.js";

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
  startEdge: CarryEdge;
  endEdge: CarryEdge;
}

function pivotEndpoint(resolution: EdgeResolution): Endpoint | null {
  return resolution.status === "carried" && resolution.counter
    ? { minute: resolution.minute, value: resolution.counter, refs: resolution.references, conflicted: false }
    : null;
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
    const meter = endpoints[0].value.meter;
    const direction = endpoints[0].value.direction;
    const first = endpoints[0];
    const last = endpoints.at(-1)!;
    const register = first.conflicted ? null : first.value;
    const startResolution = resolveBoundary(
      desk, target, declaration, meter, direction, "start",
      first.minute === declaration.start ? first : null,
      register,
    );
    const endResolution = resolveBoundary(
      desk, target, declaration, meter, direction, "end",
      last.minute === declaration.end ? last : null,
      register,
    );
    // Native readings keep their own intervals; a carried reading only pivots
    // the boundary that the target period could not observe itself.
    const points: Endpoint[] = endpoints.map(endpoint => ({ ...endpoint }));
    const openingPivot = pivotEndpoint(startResolution);
    const closingPivot = pivotEndpoint(endResolution);
    if (openingPivot) {
      points.unshift(openingPivot);
    }
    if (closingPivot) {
      points.push(closingPivot);
    }
    const segments = points.slice(1).map((event, index) =>
      evaluateSegment(points[index], event, approvals, calibrations));
    const strip = (resolution: EdgeResolution): CarryEdge => {
      const { counter: _counter, conflicted: _conflicted, ...edge } = resolution;
      return edge;
    };
    return {
      meter,
      direction,
      startMatched: startResolution.status === "native"
        || (startResolution.status === "carried" && first.minute !== declaration.start),
      endMatched: endResolution.status === "native"
        || (endResolution.status === "carried" && last.minute !== declaration.end),
      segments,
      startEdge: strip(startResolution),
      endEdge: strip(endResolution),
    };
  });
}
