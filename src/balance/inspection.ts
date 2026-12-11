import type { Direction } from "../container/model.js";
import { type Desk } from "../index/receipt-desk.js";
import { closeBook } from "./book.js";
import type { Selection } from "./permissions.js";

export function inspectMeter(desk: Desk, selection: Selection, meter: string, direction: Direction) {
  const report = closeBook(desk, selection);
  const coverage = report.meters.find(row => row.meter === meter && row.direction === direction);
  if (!coverage) {
    return { found: false as const, state: report.state };
  }
  const holds = report.blockers.filter(item => item.meter === meter && item.direction === direction);
  return {
    found: true as const,
    state: report.state,
    coverage,
    holds,
    accepted: coverage.segments.filter(segment => segment.status === "accepted").length,
  };
}
