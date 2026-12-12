import type { Entry } from "../container/model.js";
import { type Desk } from "../index/receipt-desk.js";
import type { Selection } from "../balance/permissions.js";
import { closeBook } from "../balance/book.js";
import { deskHasReference, type CarryEdge, type ReviewedEdge } from "../balance/carryover.js";

function label(entry: Entry): string {
  if (entry.kind === "counter") {
    return [entry.kind, entry.meter, entry.direction, entry.minute].join("/");
  }
  if (entry.kind === "approval") {
    return [entry.kind, entry.water, entry.purpose, entry.revision, entry.validFrom].join("/");
  }
  if (entry.kind === "calibration") {
    return [entry.kind, entry.meter, entry.direction, entry.revision, entry.validFrom].join("/");
  }
  return [entry.kind, entry.purpose].join("/");
}

function entries(desk: Desk, target: Selection): Map<string, Set<string>> {
  const source = desk.sites.get(target.site)?.get(target.period) ?? [];
  const byLabel = new Map<string, Set<string>>();
  for (const { value, ref } of source) {
    if ("purpose" in value && value.purpose !== target.purpose) {
      continue;
    }
    const key = label(value);
    const digests = byLabel.get(key) ?? new Set<string>();
    digests.add(ref.hash);
    byLabel.set(key, digests);
  }
  return byLabel;
}

export function investigate(before: Desk, after: Desk, target: Selection) {
  const first = entries(before, target);
  const second = entries(after, target);
  const different = [];
  for (const key of new Set([...first.keys(), ...second.keys()])) {
    const a = first.get(key) ?? new Set<string>();
    const b = second.get(key) ?? new Set<string>();
    const appeared = Array.from(b).filter(hash => !a.has(hash)).sort();
    const disappeared = Array.from(a).filter(hash => !b.has(hash)).sort();
    if (appeared.length || disappeared.length) {
      different.push({ key, appeared, disappeared });
    }
  }
  different.sort((a, b) => a.key.localeCompare(b.key, "en"));
  const prior = closeBook(before, target);
  const current = closeBook(after, target);
  const annotate = (edge: CarryEdge): ReviewedEdge => ({
    ...edge,
    previouslyVisible: edge.foreign
      ? edge.references.every(ref => deskHasReference(before, ref))
      : null,
  });
  return {
    target,
    previousState: prior.state,
    currentState: current.state,
    changed: different,
    currentBlockers: current.blockers,
    carryForward: {
      edges: current.carryForward.map(annotate),
      lateArrivals: current.carryForward.filter(edge => edge.foreign).map(annotate),
      missingEndpoints: current.carryForward
        .filter(edge => edge.status === "missing" || edge.status === "conflicted")
        .map(annotate),
    },
  };
}
