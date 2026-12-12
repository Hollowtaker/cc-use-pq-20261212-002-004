import assert from "node:assert/strict";
import test from "node:test";
import type { Approval, Calibration, Counter, PeriodStatement } from "../src/container/model.js";
import { encodePack } from "../src/container/pack.js";
import { openDesk } from "../src/index/receipt-desk.js";
import { closeBook, carryoverReport } from "../src/balance/book.js";
import { reviewCarryover } from "../src/balance/carryover.js";
import { issue, verify } from "../src/dispatch/certificate.js";
import { findEvidence } from "../src/dispatch/provenance.js";
import { investigate } from "../src/dispatch/source-variance.js";
import { cli } from "../src/water-ledger.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SITE = "PARK-A";
const PURPOSE = "cooling" as const;
const START = 0;
const END = 20;

type Series = [number, number, number];

interface PeriodRow {
  period: number;
  counters: Counter[];
  statement?: PeriodStatement;
  stock: [number, number];
}

const meterCounter = (
  period: number,
  meter: "M-IN" | "M-OUT",
  direction: "intake" | "discharge",
  minute: number,
  value: number,
  patch: Partial<Counter> = {},
): Counter => ({
  kind: "counter", site: SITE, period, meter, minute, value, calibration: 3,
  water: "rain", purpose: PURPOSE, direction, ...patch,
});

const standardCounters = (period: number, intake: Series, discharge: Series): Counter[] => [
  meterCounter(period, "M-IN", "intake", 0, intake[0]),
  meterCounter(period, "M-IN", "intake", 10, intake[1]),
  meterCounter(period, "M-IN", "intake", 20, intake[2]),
  meterCounter(period, "M-OUT", "discharge", 0, discharge[0]),
  meterCounter(period, "M-OUT", "discharge", 10, discharge[1]),
  meterCounter(period, "M-OUT", "discharge", 20, discharge[2]),
];

const declaration = (period: number, stock: [number, number]): PeriodStatement => ({
  kind: "statement", site: SITE, period, purpose: PURPOSE, start: START, end: END,
  openingStock: stock[0], closingStock: stock[1], maximumDeficit: 0,
});

function packFor(row: PeriodRow, packId = 100 + row.period): Buffer {
  const approval: Approval = {
    kind: "approval", site: SITE, period: row.period, water: "rain", purpose: PURPOSE,
    validFrom: START, validUntil: END, revision: 1, maximum: 1_000,
  };
  const calIn: Calibration = {
    kind: "calibration", site: SITE, period: row.period, meter: "M-IN", revision: 3,
    validFrom: START, validUntil: END, numerator: 1, denominator: 1, direction: "intake",
  };
  const calOut: Calibration = { ...calIn, meter: "M-OUT", direction: "discharge" };
  const statement = row.statement ?? declaration(row.period, row.stock);
  return encodePack(packId, [approval, calIn, calOut, statement, ...row.counters]);
}

const target = (period: number) => ({ site: SITE, period, purpose: PURPOSE });
const INTAKE: Record<number, Series> = { 7: [10, 16, 20], 8: [20, 24, 30], 9: [30, 35, 40] };
const DISCHARGE: Record<number, Series> = { 7: [2, 6, 7], 8: [7, 9, 10], 9: [10, 12, 14] };
// Balanced stocks: each period nets +5, +7 and +6 respectively.
const STOCK: Record<number, [number, number]> = { 7: [0, 5], 8: [5, 12], 9: [12, 18] };

test("a closing reading filed with the next period's opening papers carries the boundary forward", () => {
  // Period 7 never received its own minute-20 intake reading. The physical
  // observation survives as period 8's minute-0 opening reading (same value 20).
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: standardCounters(8, INTAKE[8], DISCHARGE[8]), stock: STOCK[8] });

  const held = closeBook(openDesk([pack7]), target(7));
  assert.equal(held.state, "held");
  assert.ok(held.blockers.some(row => row.code === "gap" && row.meter === "M-IN" && row.minute === END));

  const desk = openDesk([pack7, pack8]);
  const book = closeBook(desk, target(7));
  assert.equal(book.state, "balanced");
  const intake = book.meters.find(meter => meter.direction === "intake")!;
  assert.equal(intake.endMatched, true);
  assert.deepEqual(intake.segments.map(segment => [segment.start, segment.end, segment.quantity]),
    [[0, 10, 6], [10, 20, 4]]);
  const edge = book.carryForward.find(row => row.side === "end" && row.meter === "M-IN")!;
  assert.equal(edge.status, "carried");
  assert.equal(edge.foreign, true);
  assert.equal(edge.value, 20);
  assert.deepEqual(edge.references.map(ref => ref.pack), [108]);

  // Period 8's opening stays a native reading; the same water is not counted twice.
  const next = closeBook(desk, target(8));
  assert.equal(next.state, "balanced");
  assert.equal(next.carryForward.find(row => row.side === "start" && row.meter === "M-IN")!.status, "native");
  assert.deepEqual(next.accounts, [{ water: "rain", intake: 10, discharge: 3 }]);
});

test("an opening reading filed with the previous period's closing papers carries the boundary backward", () => {
  // Period 8's minute-0 intake reading is missing; period 7's minute-20 closing
  // reading (value 20) is the same physical handover observation.
  const p8Counters = standardCounters(8, INTAKE[8], DISCHARGE[8])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === START));
  const pack7 = packFor({ period: 7, counters: standardCounters(7, INTAKE[7], DISCHARGE[7]), stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: p8Counters, stock: STOCK[8] });

  assert.equal(closeBook(openDesk([pack8]), target(8)).state, "held");
  const book = closeBook(openDesk([pack7, pack8]), target(8));
  assert.equal(book.state, "balanced");
  const edge = book.carryForward.find(row => row.side === "start" && row.meter === "M-IN")!;
  assert.equal(edge.status, "carried");
  assert.equal(edge.foreign, true);
  assert.equal(edge.value, 20);
  assert.deepEqual(edge.references.map(ref => ref.pack), [107]);
  const intake = book.meters.find(meter => meter.direction === "intake")!;
  assert.deepEqual(intake.segments.map(segment => [segment.start, segment.end, segment.quantity]),
    [[0, 10, 4], [10, 20, 6]]);
});

test("two values explaining the same boundary are never merged into one reading", () => {
  // Period 7 closes its register at 20; period 8's opening papers claim 22 for
  // the same physical handover event.
  const rivalOpen: Series = [22, 24, 30];
  const pack7 = packFor({ period: 7, counters: standardCounters(7, INTAKE[7], DISCHARGE[7]), stock: STOCK[7] });
  const pack8 = packFor({
    period: 8,
    counters: standardCounters(8, rivalOpen, DISCHARGE[8]),
    // Balanced on period 8's own readings: opening 5 + (8 intake - 3 discharge).
    stock: [5, 10],
  });

  const book = closeBook(openDesk([pack7, pack8]), target(7));
  assert.equal(book.state, "held");
  const edge = book.carryForward.find(row => row.side === "end" && row.meter === "M-IN")!;
  assert.equal(edge.status, "conflicted");
  assert.equal(edge.foreign, true);
  assert.equal(edge.cause, "different-reading");
  assert.equal(edge.value, 20);
  assert.ok(book.blockers.some(row => row.code === "carry-conflict" && row.minute === END && row.meter === "M-IN"));

  const report = carryoverReport(openDesk([pack7, pack8]), target(7));
  assert.equal(report.lateArrivals.length, 1);
  assert.deepEqual(report.missingEndpoints.map(row => [row.meter, row.side, row.status]),
    [["M-IN", "end", "conflicted"]]);
});

test("duelling foreign copies conflict even when the local period has no reading at all", () => {
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const first = meterCounter(8, "M-IN", "intake", START, 20);
  const second = meterCounter(8, "M-IN", "intake", START, 22);
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: [
    ...standardCounters(8, INTAKE[8], DISCHARGE[8]), first, second,
  ], stock: STOCK[8] });

  const book = closeBook(openDesk([pack7, pack8]), target(7));
  assert.equal(book.state, "held");
  const edge = book.carryForward.find(row => row.side === "end" && row.meter === "M-IN")!;
  assert.equal(edge.status, "conflicted");
  assert.equal(edge.cause, "duplicate-conflict");
  assert.ok(book.blockers.some(row => row.code === "carry-conflict"));
});

test("a neighbour reading on a different register dimension cannot be joined", () => {
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const mismatchedOpen: Series = [20, 24, 30];
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({
    period: 8,
    counters: standardCounters(8, mismatchedOpen, DISCHARGE[8]).map(counter =>
      counter.meter === "M-IN" && counter.minute === START ? { ...counter, calibration: 4 } : counter),
    stock: STOCK[8],
  });

  const book = closeBook(openDesk([pack7, pack8]), target(7));
  const edge = book.carryForward.find(row => row.side === "end" && row.meter === "M-IN")!;
  assert.equal(edge.status, "conflicted");
  assert.equal(edge.cause, "different-register");
  assert.equal(book.state, "held");
});

test("an unproven boundary isolates the contested register without stopping other write-offs", () => {
  // Period 7 closes its register at 20; period 8's opening papers claim 22 for
  // the same physical handover event. The discharge route is never contested.
  const rivalOpen: Series = [22, 24, 30];
  const pack7 = packFor({ period: 7, counters: standardCounters(7, INTAKE[7], DISCHARGE[7]), stock: STOCK[7] });
  const pack8 = packFor({
    period: 8,
    counters: standardCounters(8, rivalOpen, DISCHARGE[8]),
    stock: [5, 10],
  });
  const desk = openDesk([pack7, pack8]);

  const held = closeBook(desk, target(7));
  assert.equal(held.state, "held");
  // The discharge meter is fully observed and still writes off its own intervals.
  assert.deepEqual(held.accounts, [{ water: "rain", intake: 10, discharge: 5 }]);
  const discharge = held.meters.find(meter => meter.direction === "discharge")!;
  assert.ok(discharge.segments.every(segment => segment.status === "accepted"));

  // The same physical boundary is unproven from either side: period 8's native
  // 22 and the foreign 20 still cannot be treated as one reading.
  const next = closeBook(desk, target(8));
  assert.equal(next.state, "held");
  const start = next.carryForward.find(row => row.side === "start" && row.meter === "M-IN")!;
  assert.equal(start.status, "conflicted");
  // But period 8's own discharge write-off is unaffected by the intake contest.
  assert.deepEqual(next.accounts, [{ water: "rain", intake: 8, discharge: 3 }]);
});

test("only the directly adjacent period can be used as a handover source", () => {
  // Period 7's close is missing. Period 8 brings nothing usable, but a period-9
  // capsule happens to contain an M-IN reading on its own opening edge.
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const p8Counters = standardCounters(8, INTAKE[8], DISCHARGE[8])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === START));
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: p8Counters, stock: STOCK[8] });
  const pack9 = packFor({ period: 9, counters: standardCounters(9, INTAKE[9], DISCHARGE[9]), stock: STOCK[9] });

  const book = closeBook(openDesk([pack7, pack8, pack9]), target(7));
  const edge = book.carryForward.find(row => row.side === "end" && row.meter === "M-IN")!;
  assert.equal(edge.status, "missing");
  assert.equal(edge.foreign, false);
  assert.equal(book.state, "held");
});

test("a carry needs the neighbour statement to be authoritative", () => {
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: standardCounters(8, INTAKE[8], DISCHARGE[8]), stock: STOCK[8] });
  const rivalPack = encodePack(109, [{ ...declaration(8, STOCK[8]), closingStock: 999 }]);

  const book = closeBook(openDesk([pack7, pack8, rivalPack]), target(7));
  const edge = book.carryForward.find(row => row.side === "end" && row.meter === "M-IN")!;
  assert.equal(edge.status, "missing");
  assert.equal(edge.foreign, false);
  assert.equal(book.state, "held");
});

test("the same intake replays identically month after month across three periods", () => {
  // Period 7 misses its closing intake reading; every later replay must still
  // reach the same decision from period 8's opening papers.
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: standardCounters(8, INTAKE[8], DISCHARGE[8]), stock: STOCK[8] });
  const pack9 = packFor({ period: 9, counters: standardCounters(9, INTAKE[9], DISCHARGE[9]), stock: STOCK[9] });
  const shuffled = openDesk([pack9, pack7, pack8]);
  const ordered = openDesk([pack7, pack8, pack9]);

  for (const period of [7, 8, 9]) {
    const first = closeBook(shuffled, target(period));
    const second = closeBook(ordered, target(period));
    assert.equal(first.state, "balanced");
    assert.equal(second.state, "balanced");
    assert.deepEqual(first.accounts, second.accounts);
    assert.deepEqual(first.carryForward, second.carryForward);
  }
  // Each physical interval contributes its water to exactly one period.
  const totals = [7, 8, 9].map(period => closeBook(ordered, target(period)).accounts[0]);
  assert.deepEqual(totals.map(account => account.intake), [10, 10, 10]);
  assert.deepEqual(totals.map(account => account.discharge), [5, 3, 4]);
});

test("review states whether the join was visible at the previous issuance", async () => {
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: standardCounters(8, INTAKE[8], DISCHARGE[8]), stock: STOCK[8] });

  const before = openDesk([pack7]);
  const after = openDesk([pack7, pack8]);
  const review = reviewCarryover(after, before, target(7));
  assert.equal(review.state, "balanced");
  const carriedEdge = review.edges.find(edge => edge.status === "carried")!;
  assert.equal(carriedEdge.previouslyVisible, false);
  assert.deepEqual(review.newlyVisible.map(edge => edge.meter + ":" + edge.side), ["M-IN:end"]);
  assert.deepEqual(review.missingEndpoints, []);

  const repeat = reviewCarryover(after, after, target(7));
  assert.equal(repeat.edges.find(edge => edge.status === "carried")!.previouslyVisible, true);
  assert.deepEqual(repeat.newlyVisible, []);

  const inspected = investigate(before, after, target(7));
  assert.equal(inspected.carryForward.lateArrivals[0].previouslyVisible, false);
  assert.equal(inspected.currentState, "balanced");

  const folder = await mkdtemp(join(tmpdir(), "carry-"));
  try {
    const seven = join(folder, "p7.wlc");
    const eight = join(folder, "p8.wlc");
    await writeFile(seven, pack7);
    await writeFile(eight, pack8);
    const output = await cli(["carryover", SITE, "7", PURPOSE, seven, eight]) as ReturnType<typeof carryoverReport>;
    assert.equal(output.state, "balanced");
    assert.equal(output.lateArrivals.find(edge => edge.meter === "M-IN")!.side, "end");
    const rechecked = await cli(["carryover-review", SITE, "7", PURPOSE, seven, "--", seven, eight]) as ReturnType<typeof reviewCarryover>;
    assert.equal(rechecked.edges.find(edge => edge.status === "carried")!.previouslyVisible, false);
    await assert.rejects(
      cli(["carryover-review", SITE, "7", PURPOSE, seven, eight]),
      /separate the previous and current capsule files/,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("certificates pin the neighbour capsule that proves a carried boundary", () => {
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.meter === "M-IN" && counter.minute === END));
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: standardCounters(8, INTAKE[8], DISCHARGE[8]), stock: STOCK[8] });
  const desk = openDesk([pack7, pack8]);
  const issuance = issue(desk, target(7));
  assert.ok(issuance.issued);
  assert.deepEqual(issuance.certificate.sourcePacks.map(claim => claim.pack), [107, 108]);
  assert.deepEqual(verify(desk, issuance.certificate), { valid: true });
  // Replaying without the late neighbour capsule can no longer reproduce the decision.
  assert.deepEqual(verify(openDesk([pack7]), issuance.certificate), { valid: false, reason: "source-changed" });
  // A capsule carrying another number is not a substitute original.
  const repacked = encodePack(208, openDesk([pack8]).capsules.get(108)!.items.map(item => item.value));
  assert.deepEqual(verify(openDesk([pack7, repacked]), issuance.certificate), { valid: false, reason: "source-changed" });
  // The foreign handover reading is traceable to its neighbour-capsule entry.
  const proof = findEvidence(desk, issuance.certificate, "counter");
  assert.equal(proof.verification.valid, true);
  const foreign = proof.evidence.find(item => item.state === "found"
    && item.value.kind === "counter" && item.value.period === 8 && item.value.minute === 0);
  assert.ok(foreign && foreign.state === "found");
  assert.equal(foreign.ref.pack, 108);
});

test("carry decisions never fabricate a missing meter route", () => {
  // Period 7 has discharge only; no intake route exists and the neighbour cannot invent one.
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7]).filter(counter => counter.direction !== "intake");
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: standardCounters(8, INTAKE[8], DISCHARGE[8]), stock: STOCK[8] });
  const book = closeBook(openDesk([pack7, pack8]), target(7));
  assert.equal(book.state, "held");
  assert.ok(book.blockers.some(row => row.code === "no-intake"));
  assert.equal(book.carryForward.filter(edge => edge.status === "carried").length, 0);
});

test("a late arrival and a still-missing endpoint are reported as separate effects", () => {
  // M-IN's close is rescued from period 8; M-OUT's close is absent everywhere.
  const p7Counters = standardCounters(7, INTAKE[7], DISCHARGE[7])
    .filter(counter => !(counter.minute === END));
  const p8Counters = standardCounters(8, INTAKE[8], DISCHARGE[8])
    .filter(counter => !(counter.meter === "M-OUT" && counter.minute === START));
  const pack7 = packFor({ period: 7, counters: p7Counters, stock: STOCK[7] });
  const pack8 = packFor({ period: 8, counters: p8Counters, stock: STOCK[8] });
  const report = carryoverReport(openDesk([pack7, pack8]), target(7));
  assert.equal(report.state, "held");
  assert.deepEqual(report.lateArrivals.map(edge => edge.meter + ":" + edge.side), ["M-IN:end"]);
  assert.deepEqual(report.missingEndpoints.map(edge => edge.meter + ":" + edge.side), ["M-OUT:end"]);
  assert.deepEqual([...new Set(report.blockers.map(row => row.code))].sort(), ["gap"]);
});
