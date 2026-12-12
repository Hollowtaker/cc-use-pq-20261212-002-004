import type { Counter, Direction, PeriodStatement, Purpose, Supply } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import { byKind, type Desk } from "../index/receipt-desk.js";
import { statement, type Selection } from "./permissions.js";
import { carryoverReport } from "./book.js";

/**
 * Resolution of one declaration boundary (the opening or closing minute of a
 * period statement) for one physical meter register.
 *
 * - native: a reading recorded inside the target period proves the boundary.
 * - carried: the boundary is joined to a physical reading recorded in the
 *   adjacent period's intake (a late handover document).
 * - conflicted: more than one value explains the same boundary; no reading is
 *   chosen on the ledger's own authority.
 * - missing: no physical reading proves the boundary.
 */
export type CarryEdgeStatus = "native" | "carried" | "conflicted" | "missing";
export type CarrySide = "start" | "end";

export interface RegisterSignature {
  water: Supply;
  purpose: Purpose;
  calibration: number;
}

export interface CarryEdge {
  meter: string;
  direction: Direction;
  side: CarrySide;
  minute: number;
  status: CarryEdgeStatus;
  /** True when every supporting reading is filed under the adjacent period. */
  foreign: boolean;
  value: number | null;
  register: RegisterSignature | null;
  references: Reference[];
  cause: string | null;
}

export interface EdgeResolution extends CarryEdge {
  /** The counter object used to evaluate the pivoted segment, when proven. */
  counter: Counter | null;
  /** True when the underlying observations disagree with each other. */
  conflicted: boolean;
}

export interface NativeEndpoint {
  minute: number;
  value: Counter;
  refs: Reference[];
  conflicted: boolean;
}

interface FullSignature extends RegisterSignature {
  meter: string;
  direction: Direction;
  purpose: Purpose;
}

interface ForeignEndpoint {
  value: Counter;
  refs: Reference[];
  conflicted: boolean;
}

function signatureOf(counter: Counter): FullSignature {
  return {
    meter: counter.meter,
    direction: counter.direction,
    water: counter.water,
    purpose: counter.purpose,
    calibration: counter.calibration,
  };
}

function sortRefs(refs: Reference[]): Reference[] {
  const unique = new Map(refs.map(ref => [ref.pack + "/" + ref.entry, ref]));
  return Array.from(unique.values()).sort((a, b) => a.pack - b.pack || a.entry - b.entry);
}

/**
 * Looks up the handover reading recorded in the neighbouring period. Each
 * period keeps its own minute axis (restarting at zero), so one physical event
 * is both the target's boundary and the neighbour's facing edge:
 *
 * - a closing handover (target end) is the next period's *opening* observation;
 * - an opening handover (target start) is the previous period's *closing* one.
 *
 * The neighbour statement must be authoritative and the reading has to be filed
 * exactly on that facing declaration edge. Raw minute numbers are never compared
 * across the two periods' independent axes.
 */
function foreignEndpoint(
  desk: Desk,
  target: Selection,
  side: CarrySide,
  register: FullSignature,
): ForeignEndpoint | null {
  const neighbourPeriod = target.period + (side === "start" ? -1 : 1);
  const neighbour: Selection = { ...target, period: neighbourPeriod };
  const picked = statement(desk, neighbour);
  if (picked.status !== "selected") {
    return null;
  }
  const neighbourMinute = side === "start"
    ? picked.authority.value.end
    : picked.authority.value.start;
  const rows = byKind(desk, target.site, neighbourPeriod, "counter").filter(item => {
    const counter = item.value;
    return counter.minute === neighbourMinute
      && counter.meter === register.meter
      && counter.direction === register.direction
      && counter.purpose === register.purpose;
  });
  if (!rows.length) {
    return null;
  }
  const first = rows[0].value;
  const conflicted = rows.some(item => JSON.stringify(item.value) !== JSON.stringify(first));
  return { value: first, refs: sortRefs(rows.map(item => item.ref)), conflicted };
}

function registerView(register: FullSignature): RegisterSignature {
  return { water: register.water, purpose: register.purpose, calibration: register.calibration };
}

/**
 * Resolves a single month boundary. Physical table, endpoint reading and
 * register dimensions must all corroborate each other before a join is made.
 */
export function resolveBoundary(
  desk: Desk,
  target: Selection,
  declaration: PeriodStatement,
  meter: string,
  direction: Direction,
  side: CarrySide,
  native: NativeEndpoint | null,
  register: FullSignature | null,
): EdgeResolution {
  const boundary = side === "start" ? declaration.start : declaration.end;
  const base: EdgeResolution = {
    meter,
    direction,
    side,
    minute: boundary,
    status: "missing",
    foreign: false,
    value: null,
    register: register ? registerView(register) : null,
    references: [],
    cause: null,
    counter: null,
    conflicted: false,
  };
  if (native?.conflicted) {
    return {
      ...base,
      status: "missing",
      value: native.value.value,
      references: sortRefs(native.refs),
      cause: "duplicate-conflict",
      conflicted: true,
    };
  }
  const foreign = register
    ? foreignEndpoint(desk, target, side, register)
    : null;
  if (native) {
    const local = native.value;
    if (!foreign) {
      return {
        ...base,
        status: "native",
        value: local.value,
        register: registerView(signatureOf(local)),
        references: sortRefs(native.refs),
        counter: local,
      };
    }
    const joined = sortRefs([...native.refs, ...foreign.refs]);
    if (foreign.conflicted) {
      return {
        ...base,
        status: "conflicted",
        foreign: true,
        value: local.value,
        references: joined,
        cause: "duplicate-conflict",
        conflicted: true,
      };
    }
    const other = foreign.value;
    if (other.water !== local.water || other.calibration !== local.calibration) {
      return {
        ...base,
        status: "conflicted",
        foreign: true,
        value: local.value,
        references: joined,
        cause: "different-register",
        conflicted: true,
      };
    }
    if (other.value !== local.value) {
      return {
        ...base,
        status: "conflicted",
        foreign: true,
        value: local.value,
        references: joined,
        cause: "different-reading",
        conflicted: true,
      };
    }
    return {
      ...base,
      status: "native",
      value: local.value,
      register: registerView(signatureOf(local)),
      references: joined,
      counter: local,
    };
  }
  if (!register) {
    return { ...base, cause: "endpoint-missing" };
  }
  if (!foreign) {
    return { ...base, cause: "endpoint-missing" };
  }
  if (foreign.conflicted) {
    return {
      ...base,
      status: "conflicted",
      foreign: true,
      value: foreign.value.value,
      references: foreign.refs,
      cause: "duplicate-conflict",
      conflicted: true,
    };
  }
  const other = foreign.value;
  if (other.water !== register.water || other.calibration !== register.calibration) {
    return {
      ...base,
      status: "conflicted",
      foreign: true,
      value: other.value,
      references: foreign.refs,
      cause: "different-register",
      conflicted: true,
    };
  }
  const pivot: Counter = { ...other, period: target.period, minute: boundary };
  return {
    ...base,
    status: "carried",
    foreign: true,
    value: other.value,
    references: foreign.refs,
    counter: pivot,
  };
}

/** Re-proves a reference against a previously received intake desk. */
export function deskHasReference(desk: Desk, ref: Reference): boolean {
  const capsule = desk.capsules.get(ref.pack);
  return !!capsule && capsule.items.some(item =>
    item.ref.entry === ref.entry && item.ref.hash === ref.hash);
}

export interface ReviewedEdge extends CarryEdge {
  /**
   * Whether the join evidence was already present in the intake used for the
   * previous issuance. Null for edges that do not lean on a neighbour period.
   */
  previouslyVisible: boolean | null;
}

export interface CarryoverReview {
  selection: Selection;
  state: "balanced" | "held";
  edges: ReviewedEdge[];
  lateArrivals: ReviewedEdge[];
  missingEndpoints: ReviewedEdge[];
  /** Late joins whose evidence arrived after the previous issuance. */
  newlyVisible: ReviewedEdge[];
}

/**
 * Re-runs a month-boundary review against the intake that backed the previous
 * issuance, so each carried edge states whether it was already visible then.
 * The same capsule set may be replayed month after month because the decision
 * depends only on the physical readings and their dimensions.
 */
export function reviewCarryover(desk: Desk, previous: Desk, target: Selection): CarryoverReview {
  const report = carryoverReport(desk, target);
  const annotate = (edge: CarryEdge): ReviewedEdge => ({
    ...edge,
    previouslyVisible: edge.foreign
      ? edge.references.every(ref => deskHasReference(previous, ref))
      : null,
  });
  const edges = report.edges.map(annotate);
  const lateArrivals = edges.filter(edge => edge.foreign);
  return {
    selection: target,
    state: report.state,
    edges,
    lateArrivals,
    missingEndpoints: edges.filter(edge => edge.status === "missing" || edge.status === "conflicted"),
    newlyVisible: lateArrivals.filter(edge => edge.previouslyVisible === false),
  };
}
