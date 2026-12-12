import { periodNumber, purposeName, siteId, type Supply } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import type { Desk } from "../index/receipt-desk.js";
import { statement, type Selection } from "./permissions.js";
import { deriveSegments, type MeterCoverage } from "./segments.js";
import type { CarryEdge } from "./carryover.js";

export interface Blocker {
  code: "statement-missing" | "statement-conflict" | "no-intake" | "no-discharge"
    | "gap" | "carry-conflict" | "invalid-segment" | "outside-variance";
  meter?: string;
  direction?: "intake" | "discharge";
  minute?: number;
  cause?: string;
}

export interface WaterAccount {
  water: Supply;
  intake: number;
  discharge: number;
}

export interface BookReport {
  selection: Selection;
  state: "balanced" | "held";
  blockers: Blocker[];
  meters: MeterCoverage[];
  accounts: WaterAccount[];
  opening: number | null;
  closing: number | null;
  deficit: number | null;
  tolerance: number | null;
  sources: Reference[];
  carryForward: CarryEdge[];
}

function empty(target: Selection): BookReport {
  return {
    selection: target, state: "held", blockers: [], meters: [], accounts: [],
    opening: null, closing: null, deficit: null, tolerance: null, sources: [], carryForward: [],
  };
}

function edgeBlocker(edge: CarryEdge): Blocker {
  const base = {
    meter: edge.meter,
    direction: edge.direction,
    minute: edge.minute,
  };
  if (edge.status === "conflicted") {
    return { ...base, code: "carry-conflict", cause: edge.cause ?? "boundary-conflict" };
  }
  return { ...base, code: "gap" };
}

export function closeBook(desk: Desk, target: Selection): BookReport {
  siteId(target.site);
  periodNumber(target.period);
  purposeName(target.purpose);
  const report = empty(target);
  const selected = statement(desk, target);
  if (selected.status !== "selected") {
    report.sources = selected.sources;
    report.blockers.push({ code: selected.status === "missing" ? "statement-missing" : "statement-conflict" });
    return report;
  }
  const { value, sources } = selected.authority;
  report.sources = sources;
  report.opening = value.openingStock;
  report.closing = value.closingStock;
  report.tolerance = value.maximumDeficit;
  report.meters = deriveSegments(desk, target, value);
  report.carryForward = report.meters
    .flatMap(meter => [meter.startEdge, meter.endEdge])
    .toSorted((a, b) => a.meter.localeCompare(b.meter, "en")
      || a.direction.localeCompare(b.direction, "en")
      || a.side.localeCompare(b.side, "en"));
  if (!report.meters.some(meter => meter.direction === "intake")) {
    report.blockers.push({ code: "no-intake" });
  }
  if (!report.meters.some(meter => meter.direction === "discharge")) {
    report.blockers.push({ code: "no-discharge" });
  }
  const totals = new Map<Supply, WaterAccount>();
  for (const meter of report.meters) {
    for (const edge of [meter.startEdge, meter.endEdge]) {
      if (edge.status === "missing" || edge.status === "conflicted") {
        report.blockers.push(edgeBlocker(edge));
      }
    }
    for (const entry of meter.segments) {
      if (entry.status !== "accepted" || entry.water === null || entry.quantity === null) {
        report.blockers.push({ code: "invalid-segment", meter: meter.meter,
          direction: meter.direction, minute: entry.start, cause: entry.status });
        continue;
      }
      const account = totals.get(entry.water) ?? { water: entry.water, intake: 0, discharge: 0 };
      account[entry.direction] += entry.quantity;
      totals.set(entry.water, account);
    }
  }
  report.accounts = Array.from(totals.values()).sort((a, b) => a.water.localeCompare(b.water, "en"));
  if (report.blockers.length) {
    return report;
  }
  const net = report.accounts.reduce((sum, account) => sum + account.intake - account.discharge, 0);
  report.deficit = value.openingStock + net - value.closingStock;
  if (Math.abs(report.deficit) > value.maximumDeficit) {
    report.blockers.push({ code: "outside-variance" });
    return report;
  }
  report.state = "balanced";
  return report;
}

export interface CarryoverReport {
  selection: Selection;
  state: BookReport["state"];
  edges: CarryEdge[];
  /** Boundaries joined through documents filed under an adjacent period. */
  lateArrivals: CarryEdge[];
  /** Boundaries with no proven physical reading (absent observations or contests). */
  missingEndpoints: CarryEdge[];
  blockers: Blocker[];
}

/**
 * Separates the two operational effects named in the handover rules: the
 * boundaries rescued by late-arriving neighbour documents, and the boundaries
 * that still cannot be proven and therefore keep the book open.
 */
export function carryoverReport(desk: Desk, target: Selection): CarryoverReport {
  const report = closeBook(desk, target);
  const edges = report.carryForward;
  return {
    selection: target,
    state: report.state,
    edges,
    lateArrivals: edges.filter(edge => edge.foreign),
    missingEndpoints: edges.filter(edge => edge.status === "missing" || edge.status === "conflicted"),
    blockers: report.blockers,
  };
}
