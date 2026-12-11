import type { Direction, Supply } from "../container/model.js";
import { closeBook, type BookReport } from "../balance/book.js";
import type { Selection } from "../balance/permissions.js";
import type { Segment } from "../balance/segments.js";
import type { Desk } from "../index/receipt-desk.js";

interface Difference {
  meter: string;
  direction: Direction;
  start: number;
  end: number;
  before: Pick<Segment, "status" | "water" | "quantity"> | null;
  after: Pick<Segment, "status" | "water" | "quantity"> | null;
}

interface AccountDifference {
  water: Supply;
  intake: number;
  discharge: number;
}

function segmentKey(segment: Segment): string {
  return [segment.meter, segment.direction, segment.start, segment.end].join(":");
}

function makeIndex(report: BookReport) {
  const result = new Map<string, Segment>();
  for (const meter of report.meters) {
    for (const segment of meter.segments) {
      result.set(segmentKey(segment), segment);
    }
  }
  return result;
}

function details(segment: Segment | undefined) {
  return segment ? { status: segment.status, water: segment.water, quantity: segment.quantity } : null;
}

export function compareBooks(before: Desk, after: Desk, selection: Selection) {
  const left = closeBook(before, selection);
  const right = closeBook(after, selection);
  const a = makeIndex(left);
  const b = makeIndex(right);
  const changed: Difference[] = [];
  for (const id of Array.from(new Set([...a.keys(), ...b.keys()]))) {
    const prior = a.get(id);
    const newer = b.get(id);
    const source = prior ?? newer!;
    const oldValue = details(prior);
    const newValue = details(newer);
    if (oldValue?.status === newValue?.status
        && oldValue?.water === newValue?.water && oldValue?.quantity === newValue?.quantity) {
      continue;
    }
    changed.push({
      meter: source.meter, direction: source.direction, start: source.start, end: source.end,
      before: oldValue, after: newValue,
    });
  }
  changed.sort((x, y) => x.meter.localeCompare(y.meter, "en") || x.direction.localeCompare(y.direction, "en")
    || x.start - y.start || x.end - y.end);
  const accounts: AccountDifference[] = [];
  if (left.state === "balanced" && right.state === "balanced") {
    const types = new Set([...left.accounts, ...right.accounts].map(account => account.water));
    for (const water of Array.from(types).sort()) {
      const a = left.accounts.find(row => row.water === water);
      const b = right.accounts.find(row => row.water === water);
      const intake = (b?.intake ?? 0) - (a?.intake ?? 0);
      const discharge = (b?.discharge ?? 0) - (a?.discharge ?? 0);
      if (intake !== 0 || discharge !== 0) {
        accounts.push({ water, intake, discharge });
      }
    }
  }
  return {
    before: left.state, after: right.state, changed, accounts,
    beforeBlockers: left.blockers, afterBlockers: right.blockers,
  };
}
