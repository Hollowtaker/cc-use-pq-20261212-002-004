import { integer, periodNumber, purposeName, siteId } from "../container/model.js";
import { fingerprint, type Reference } from "../container/pack.js";
import { closeBook, type BookReport, type WaterAccount } from "../balance/book.js";
import type { Selection } from "../balance/permissions.js";
import type { Desk } from "../index/receipt-desk.js";
interface PackClaim {
  pack: number;
  digest: string;
}

interface Contract {
  schema: "WATER-CLOSE/1";
  target: Selection;
  opening: number;
  closing: number;
  deficit: number;
  tolerance: number;
  accounts: WaterAccount[];
  sourcePacks: PackClaim[];
  evidence: Reference[];
}

export interface Certificate extends Contract {
  hash: string;
}

export type Issuance =
  | { issued: true; certificate: Certificate }
  | { issued: false; report: BookReport };

function references(report: BookReport): Reference[] {
  const unique = new Map<string, Reference>();
  const add = (ref: Reference) => unique.set(ref.pack + "/" + ref.entry, ref);
  report.sources.forEach(add);
  for (const meter of report.meters) {
    for (const interval of meter.segments) {
      interval.readings.forEach(add);
      interval.calibration.forEach(add);
      interval.approval.forEach(add);
    }
  }
  report.carryForward.forEach(edge => edge.references.forEach(add));
  return Array.from(unique.values()).sort((a, b) => a.pack - b.pack || a.entry - b.entry);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object).sort().map(key => JSON.stringify(key) + ":" + canonical(object[key])).join(",") + "}";
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new TypeError("unsupported certificate field");
  }
  return encoded;
}

function evidenceHash(record: Contract): string {
  return fingerprint(Buffer.from(canonical(record))).toString("hex");
}

function sourcePackClaims(desk: Desk, selection: Selection): PackClaim[] {
  const report = closeBook(desk, selection);
  const ids = new Set((desk.sites.get(selection.site)?.get(selection.period) ?? []).map(row => row.ref.pack));
  for (const edge of report.carryForward) {
    for (const ref of edge.references) {
      ids.add(ref.pack);
    }
  }
  return Array.from(ids).sort((a, b) => a - b).map(pack => ({
    pack, digest: desk.capsules.get(pack)!.digest,
  }));
}

export function issue(desk: Desk, selection: Selection): Issuance {
  const report = closeBook(desk, selection);
  if (report.state !== "balanced") {
    return { issued: false, report };
  }
  const claim: Contract = {
    schema: "WATER-CLOSE/1",
    target: { site: selection.site, period: selection.period, purpose: selection.purpose },
    opening: report.opening!,
    closing: report.closing!,
    deficit: report.deficit!,
    tolerance: report.tolerance!,
    accounts: report.accounts,
    sourcePacks: sourcePackClaims(desk, selection),
    evidence: references(report),
  };
  return { issued: true, certificate: { ...claim, hash: evidenceHash(claim) } };
}

function object(input: unknown, fields: string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("certificate object expected");
  }
  const row = input as Record<string, unknown>;
  if (Object.keys(row).length !== fields.length || !fields.every(key => Object.hasOwn(row, key))) {
    throw new TypeError("unexpected certificate fields");
  }
  return row;
}

function sha(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new TypeError("invalid certificate digest");
  }
  return value;
}

function parseClaims(input: unknown): PackClaim[] {
  if (!Array.isArray(input) || !input.length || input.length > 40) {
    throw new RangeError("invalid certificate pack count");
  }
  let last = 0;
  return input.map(value => {
    const row = object(value, ["pack", "digest"]);
    const pack = integer(row.pack, last + 1, 0xffffffff, "pack");
    last = pack;
    return { pack, digest: sha(row.digest) };
  });
}

function parseEvidence(input: unknown, packs: Set<number>): Reference[] {
  if (!Array.isArray(input) || !input.length || input.length > 16_000) {
    throw new RangeError("invalid certificate evidence count");
  }
  let lastPack = 0;
  let lastEntry = 0;
  return input.map(value => {
    const row = object(value, ["pack", "entry", "hash"]);
    const pack = integer(row.pack, 1, 0xffffffff, "pack");
    const entry = integer(row.entry, 1, 0xffff, "entry");
    if (!packs.has(pack) || pack < lastPack || (pack === lastPack && entry <= lastEntry)) {
      throw new RangeError("unsorted certificate evidence");
    }
    lastPack = pack;
    lastEntry = entry;
    return { pack, entry, hash: sha(row.hash) };
  });
}

function parseAccounts(input: unknown): WaterAccount[] {
  if (!Array.isArray(input) || !input.length || input.length > 3) {
    throw new RangeError("invalid account count");
  }
  let previous = "";
  return input.map(value => {
    const row = object(value, ["water", "intake", "discharge"]);
    const { water } = row;
    if ((water !== "rain" && water !== "reclaimed" && water !== "desalinated") || water <= previous) {
      throw new RangeError("invalid certificate account type or order");
    }
    previous = water;
    return {
      water, intake: integer(row.intake, 0, Number.MAX_SAFE_INTEGER, "intake"),
      discharge: integer(row.discharge, 0, Number.MAX_SAFE_INTEGER, "discharge"),
    };
  });
}

export function readCertificate(input: unknown): Certificate {
  const row = object(input, ["schema", "target", "opening", "closing", "deficit", "tolerance",
    "accounts", "sourcePacks", "evidence", "hash"]);
  if (row.schema !== "WATER-CLOSE/1") {
    throw new TypeError("unsupported certificate version");
  }
  const target = object(row.target, ["site", "period", "purpose"]);
  const sourcePacks = parseClaims(row.sourcePacks);
  const record: Contract = {
    schema: row.schema,
    target: { site: siteId(target.site), period: periodNumber(target.period), purpose: purposeName(target.purpose) },
    opening: integer(row.opening, 0, 1_000_000_000, "opening"),
    closing: integer(row.closing, 0, 1_000_000_000, "closing"),
    deficit: integer(row.deficit, -1_000_000_000, 1_000_000_000, "deficit"),
    tolerance: integer(row.tolerance, 0, 1_000_000_000, "tolerance"),
    accounts: parseAccounts(row.accounts),
    sourcePacks,
    evidence: parseEvidence(row.evidence, new Set(sourcePacks.map(claim => claim.pack))),
  };
  const hash = sha(row.hash);
  if (evidenceHash(record) !== hash) {
    throw new TypeError("certificate digest does not match");
  }
  return { ...record, hash };
}

export function verify(desk: Desk, unknown: unknown):
  | { valid: true }
  | { valid: false; reason: "bad-certificate" | "source-changed" | "book-held" | "decision-changed" } {
  let proof: Certificate;
  try {
    proof = readCertificate(unknown);
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof RangeError)) {
      throw error;
    }
    return { valid: false, reason: "bad-certificate" };
  }
  if (canonical(sourcePackClaims(desk, proof.target)) !== canonical(proof.sourcePacks)) {
    return { valid: false, reason: "source-changed" };
  }
  const replay = issue(desk, proof.target);
  if (!replay.issued) {
    return { valid: false, reason: "book-held" };
  }
  return replay.certificate.hash === proof.hash ? { valid: true } : { valid: false, reason: "decision-changed" };
}
