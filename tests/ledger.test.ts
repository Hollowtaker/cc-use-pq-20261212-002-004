import assert from "node:assert/strict";
import test from "node:test";
import { encodePack, decodePack } from "../src/container/pack.js";
import { openDesk } from "../src/index/receipt-desk.js";
import { closeBook } from "../src/balance/book.js";
import { eligibilityCalendar, comparePermissionCalendars } from "../src/balance/calendar.js";
import { accountTimeline } from "../src/balance/stocktake.js";
import { meterHistory, retentionInventory } from "../src/index/retention.js";
import { approval, calibration, complete, counter, fixture, out, outCalibration, statement, target } from "./fixtures.js";

test("mixed calibration scales reach a verifiable closing account", () => {
  const desk = openDesk([complete()]);
  const book = closeBook(desk, target);
  assert.equal(book.state, "balanced");
  assert.equal(book.deficit, 0);
  assert.equal(book.opening, 3);
  assert.equal(book.closing, 18);
  assert.deepEqual(book.meters.map(x => [x.direction, x.startMatched, x.endMatched, x.segments.map(s => s.quantity)]),
    [["intake", true, true, [12, 8]], ["discharge", true, true, [4, 1]]]);
  assert.deepEqual(book.accounts, [{ water: "rain", intake: 20, discharge: 5 }]);
  assert.equal(book.meters[0].segments[0].calibration.length, 1);
  assert.equal(book.meters[0].segments[0].approval.length, 1);
});

test("damaged interior counter changes the interval and a missing endpoint holds a ledger", () => {
  const bytes = complete();
  const last = decodePack(bytes).items[9];
  bytes[last.offset] ^= 1;
  const book = closeBook(openDesk([bytes]), target);
  assert.equal(book.state, "held");
  assert.equal(book.deficit, null);
  assert.ok(book.blockers.some(row => row.code === "gap" && row.meter === "M-OUT" && row.minute === 20));
  assert.deepEqual(book.accounts,[{ water: "rain", intake: 20, discharge: 4 }]);
  assert.equal(book.meters[1].segments.length, 1);
});

test("only observations for the same purpose and reported period enter the ledger", () => {
  const unrelated = encodePack(2, [
    counter({ value: 99, purpose: "rinsing" }),
    counter({ value: 99, site: "PARK-B" }),
    counter({ value: 99, period: 8 }),
    statement({ closingStock: 555, purpose: "process" }),
  ]);
  const desk = openDesk([unrelated, complete()]);
  const book = closeBook(desk, target);
  assert.equal(book.state, "balanced");
  assert.equal(book.closing, 18);
  assert.equal(book.meters[0].segments[0].readings.length, 2);
  assert.equal(closeBook(desk, { ...target, site: "PARK-B" }).blockers[0].code, "statement-missing");
});

test("semantically equal statement copies stay usable while conflicting statements hold all totals", () => {
  const duplicate = encodePack(3, [statement()]);
  const conflicting = encodePack(4, [statement({ closingStock: 200 })]);
  const clear = closeBook(openDesk([complete(), duplicate]), target);
  assert.equal(clear.sources.length, 2);
  const blocked = closeBook(openDesk([complete(), duplicate, conflicting]), target);
  assert.equal(blocked.state, "held");
  assert.equal(blocked.blockers[0].code, "statement-conflict");
  assert.equal(blocked.deficit, null);
  assert.equal(blocked.sources.length, 3);
  assert.deepEqual(blocked.meters, []);
});

test("higher approval revision applies only in its window and enforces its cap", () => {
  const latest = encodePack(3, [approval({ revision: 3, validFrom: 10, maximum: 6 })]);
  const evaluated = closeBook(openDesk([complete(), latest]), target);
  assert.equal(evaluated.state, "held");
  const [first, second] = evaluated.meters[0].segments;
  assert.equal(first.status, "accepted");
  assert.equal(second.status, "over-approval-limit");
  assert.equal(second.approval[0].pack, 3);
  const caps = eligibilityCalendar(openDesk([complete(), latest]), target, 0, 20);
  assert.deepEqual(caps.filter(row => row.source === "rain").map(row => [row.start, row.end, row.maximum]),
    [[0, 10, 100], [10, 20, 6]]);
});

test("a contested calibration blocks the affected meter, even when the period would otherwise balance", () => {
  const conflict = encodePack(3, [calibration({ denominator: 2 })]);
  const book = closeBook(openDesk([complete(), conflict]), target);
  assert.equal(book.state, "held");
  assert.deepEqual(book.meters[0].segments.map(x => x.status), ["calibration-conflict", "calibration-conflict"]);
  assert.equal(book.meters[0].segments[0].calibration.length, 2);
  assert.deepEqual(book.accounts, [{ water: "rain", intake: 0, discharge: 5 }]);
});

test("equal counter copies retain the source while disagreement is not assigned an arbitrary reading", () => {
  const duplicate = encodePack(3, [counter({ value: 16, minute: 10 })]);
  const different = encodePack(4, [counter({ value: 17, minute: 10 })]);
  const pass = closeBook(openDesk([complete(), duplicate]), target);
  assert.equal(pass.state, "balanced");
  assert.equal(pass.meters[0].segments[0].readings.length, 3);
  const hold = closeBook(openDesk([complete(), duplicate, different]), target);
  assert.ok(hold.meters[0].segments.every(x => x.status === "duplicate-conflict"));
  assert.deepEqual(hold.meters[1].segments.map(x => x.status), ["accepted", "accepted"]);
});

test("negative register movement and changes of calibration are distinct", () => {
  const pack = encodePack(3, [
    approval(), calibration(), outCalibration(), statement(),
    counter({ value: 20 }), counter({ value: 10, minute: 10 }),
    counter({ value: 7, minute: 20, calibration: 4 }),
    out(), out({ value: 6, minute: 20 }),
  ]);
  const book = closeBook(openDesk([pack]), target);
  assert.equal(book.state, "held");
  assert.deepEqual(book.meters[0].segments.map(row => row.status), ["counter-reversed", "different-register"]);
  assert.equal(book.meters[1].segments[0].quantity, 4);
  assert.equal(book.accounts[0].intake, 0);
});

test("fractional scale conversion keeps the interval pending rather than rounding", () => {
  const records = fixture().map(old => old.kind === "calibration" && old.meter === "M-IN"
    ? calibration({ numerator: 1, denominator: 3 }) : old);
  const book = closeBook(openDesk([encodePack(1, records)]), target);
  assert.equal(book.state, "held");
  assert.deepEqual(book.meters[0].segments.map(row => row.status), ["accepted", "non-integral"]);
  assert.equal(book.meters[0].segments[0].quantity, 2);
  assert.equal(book.meters[0].segments[1].quantity, null);
});

test("book keeps signed observed variance when all meters qualify", () => {
  const records = fixture().map(item => item.kind === "statement" ? statement({ closingStock: 20 }) : item);
  const desk = openDesk([encodePack(1, records)]);
  const report = closeBook(desk, target);
  assert.equal(report.state, "held");
  assert.equal(report.deficit, -2);
  assert.deepEqual(report.blockers,[{ code: "outside-variance" }]);
  assert.deepEqual(accountTimeline(desk, target), { usable:false, blockers: [{ code:"outside-variance" }] });
});

test("stock timeline handles simultaneous intake and withdrawal at the same observation mark", () => {
  const time = accountTimeline(openDesk([complete()]), target);
  assert.ok(time.usable);
  assert.equal(time.initial, 3);
  assert.equal(time.closing, 18);
  assert.equal(time.minimumRecorded, 3);
  assert.equal(time.firstBelowZero, null);
  assert.deepEqual(time.positions.map(p => [p.minute,p.balance,p.changes.length]), [[10, 11, 2], [20, 18, 2]]);
  assert.equal(time.positions[0].changes[1].direction, "discharge");
});

test("permission windows preserve same-revision contention at the shared boundary", () => {
  const a = approval({ purpose: "process", maximum: 12, validUntil: 10 });
  const b = approval({ purpose: "process", maximum: 18, validUntil: 10 });
  const c = approval({ purpose: "process", validFrom: 10, maximum: 7 });
  const desk = openDesk([complete(), encodePack(4, [a,b,c])]);
  const graph = comparePermissionCalendars(desk, target, "process", 0, 20);
  assert.deepEqual(graph.filter(i => i.water === "rain"), [
    { water:"rain",start:0,end:10,from:{state:"selected",maximum:100},to:{state:"conflict",maximum:null} },
    { water:"rain",start:10,end:20,from:{state:"selected",maximum:100},to:{state:"selected",maximum:7} },
  ]);
  assert.throws(() => comparePermissionCalendars(desk,target,"cooling",0,20), /different purposes/);
  assert.throws(() => eligibilityCalendar(desk,target,20,20), /calendar range/);
});

test("records from late periods are indexed for retention without contaminating meter history", () => {
  const other = encodePack(2, [
    counter({ value:49, period:8 }), counter({ purpose:"process", value:502 }),
    counter({ minute:10, value:16 }), counter({ meter:"M-X" }),
  ]);
  const desk = openDesk([other,complete()]);
  const retention = retentionInventory(desk,{site:target.site,periods:[7,9,9]});
  assert.deepEqual(retention.requested,[7,9]);
  assert.deepEqual(retention.absent,[9]);
  assert.deepEqual(retention.capsules.map(a => [a.source,a.periods,a.referenced]), [[2,[7,8],3], [8,[7],10]]);
  const history=meterHistory(desk,target.site,7,"M-IN","cooling");
  assert.deepEqual(history.map(x=>[x.minute,x.reading,x.ref.pack]),[[0,10,8],[10,16,2],[10,16,8],[20,20,8]]);
});

test("an absent source weighs differently from an accepted zero on the ledger", () => {
  const records=fixture().map(row=>row.kind==="counter"&&row.meter==="M-OUT"
    ? out({minute:row.minute,value:2}):row.kind==="statement"?statement({closingStock:23}):row);
  const success=closeBook(openDesk([encodePack(20,records)]),target);
  assert.equal(success.state,"balanced");
  assert.deepEqual(success.accounts,[{water:"rain",intake:20,discharge:0}]);
  const missing=records.filter(row=>row.kind!=="counter"||row.direction!=="discharge");
  const held=closeBook(openDesk([encodePack(20,missing)]),target);
  assert.equal(held.state,"held");
  assert.deepEqual(held.blockers,[{code:"no-discharge"}]);
  assert.equal(held.deficit,null);
});

test("exactly matched certificate tolerance is inclusive", () => {
  const input=fixture().map(row=>row.kind==="statement"?statement({closingStock:19,maximumDeficit:1}):row);
  const valid=closeBook(openDesk([encodePack(12,input)]),target);
  assert.equal(valid.state,"balanced");
  assert.equal(valid.deficit,-1);
  assert.equal(valid.tolerance,1);
  const uncertain=closeBook(openDesk([encodePack(12,[...input,statement({closingStock:19,maximumDeficit:0})])]),target);
  assert.equal(uncertain.state,"held");
  assert.equal(uncertain.deficit,null);
});

test("calibration windows do not span their declared end even if a later register uses the same device", () => {
  const records=fixture().map(row=>row.kind==="calibration"&&row.meter==="M-IN"
    ? calibration({validUntil:10}):row);
  const desk=openDesk([encodePack(13,records)]);
  const book=closeBook(desk,target);
  assert.equal(book.state,"held");
  assert.deepEqual(book.meters[0].segments.map(x=>[x.start,x.end,x.status]),[
    [0,10,"accepted"],[10,20,"calibration-missing"],
  ]);
  assert.deepEqual(book.meters[0].segments[1].calibration,[]);
  assert.equal(book.meters[1].segments[1].status,"accepted");
});

test("a distinct discharge reserve that starts late cannot be treated as complete", () => {
  const after=fixture().filter(row=>row.kind!=="counter"||row.meter!=="M-OUT"||row.minute!==0);
  const report=closeBook(openDesk([encodePack(4,after)]),target);
  assert.equal(report.state,"held");
  assert.equal(report.meters[1].startMatched,false);
  assert.equal(report.meters[1].endMatched,true);
  assert.deepEqual(report.blockers,[{code:"gap",meter:"M-OUT",direction:"discharge",minute:0}]);
});

test("the stock replay is independent of capsule arrival order",()=>{
  const records=fixture();
  const legal=encodePack(5,records.slice(0,4));
  const readings=encodePack(12,records.slice(4));
  const a=accountTimeline(openDesk([readings,legal]),target);
  const b=accountTimeline(openDesk([legal,readings,readings]),target);
  assert.deepEqual(a,b);
  assert.ok(a.usable);
  assert.equal(a.positions[1].balance,a.closing);
});

test("meter inspection separates meter-specific blockers from complete account inputs", async () => {
  const {inspectMeter}=await import("../src/balance/inspection.js");
  const invalid=encodePack(17,fixture().filter(row=>row.kind!=="counter"||row.meter!=="M-IN"||row.minute!==20));
  const desk=openDesk([invalid]);
  const intake=inspectMeter(desk,target,"M-IN","intake");
  assert.ok(intake.found);
  assert.equal(intake.accepted,1);
  assert.equal(intake.holds[0].code,"gap");
  const discharge=inspectMeter(desk,target,"M-OUT","discharge");
  assert.ok(discharge.found);
  assert.equal(discharge.state,"held");
  assert.equal(discharge.accepted,2);
  assert.deepEqual(discharge.holds,[]);
  assert.deepEqual(inspectMeter(desk,target,"M-IN","discharge"),{found:false,state:"held"});
});
