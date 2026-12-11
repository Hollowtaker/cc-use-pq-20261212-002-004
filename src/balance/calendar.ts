import { minute, type Purpose, type Supply } from "../container/model.js";
import { byKind, type Desk } from "../index/receipt-desk.js";
import { approve, authorityBreaks, type Selection } from "./permissions.js";
import type { Reference } from "../container/pack.js";

const SOURCES: readonly Supply[] = ["reclaimed", "rain", "desalinated"];

export interface EligibilityBand {
  start: number;
  end: number;
  source: Supply;
  state: "selected" | "missing" | "conflict";
  revision: number | null;
  maximum: number | null;
  evidence: Reference[];
}

function identical(a: EligibilityBand, b: EligibilityBand) {
  return a.source === b.source && a.state === b.state && a.revision === b.revision
    && a.maximum === b.maximum && JSON.stringify(a.evidence) === JSON.stringify(b.evidence);
}

export function eligibilityCalendar(desk: Desk, target: Selection, from: number, to: number): EligibilityBand[] {
  minute(from, "from");
  minute(to, "to");
  if (from >= to) {
    throw new RangeError("invalid calendar range");
  }
  const sourceRows = byKind(desk, target.site, target.period, "approval");
  const edges = authorityBreaks(sourceRows, target, from, to);
  if (edges.length > 2049) {
    throw new RangeError("calendar interval limit exceeded");
  }
  const calendar: EligibilityBand[] = [];
  for (const source of SOURCES) {
    let previous: EligibilityBand | undefined;
    for (let i = 1; i < edges.length; i++) {
      const start = edges[i - 1];
      const end = edges[i];
      const selection = approve(sourceRows, target.purpose, source, start, end);
      const band: EligibilityBand = {
        start, end, source, state: selection.status,
        revision: selection.status === "selected" ? selection.authority.value.revision : null,
        maximum: selection.status === "selected" ? selection.authority.value.maximum : null,
        evidence: selection.status === "selected" ? selection.authority.sources : selection.sources,
      };
      if (previous && identical(previous, band)) {
        previous.end = end;
      } else {
        calendar.push(band);
        previous = band;
      }
    }
  }
  return calendar;
}

export function comparePermissionCalendars(
  desk: Desk,
  target: Selection,
  otherPurpose: Purpose,
  from: number,
  to: number,
) {
  if (otherPurpose === target.purpose) {
    throw new RangeError("choose two different purposes");
  }
  const first = eligibilityCalendar(desk, target, from, to);
  const second = eligibilityCalendar(desk, { ...target, purpose: otherPurpose }, from, to);
  const result = [];
  for (const water of SOURCES) {
    const prior = first.filter(row => row.source === water);
    const after = second.filter(row => row.source === water);
    let a = 0;
    let b = 0;
    while (a < prior.length && b < after.length) {
      const x = prior[a];
      const y = after[b];
      const start = Math.max(x.start, y.start);
      const end = Math.min(x.end, y.end);
      if (start < end) {
        result.push({
          water, start, end, from: { state: x.state, maximum: x.maximum },
          to: { state: y.state, maximum: y.maximum },
        });
      }
      if (x.end <= y.end) {
        a++;
      }
      if (y.end <= x.end) {
        b++;
      }
    }
  }
  return result;
}
