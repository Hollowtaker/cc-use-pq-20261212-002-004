import assert from "node:assert/strict";
import { decodePack, encodePack } from "../src/container/pack.js";
import { openDesk } from "../src/index/receipt-desk.js";
import { closeBook, carryoverReport } from "../src/balance/book.js";
import { issue, verify } from "../src/dispatch/certificate.js";
import { findEvidence } from "../src/dispatch/provenance.js";
import { reviewCarryover } from "../src/balance/carryover.js";
import { fixture, target, counter } from "../tests/fixtures.js";

const records=fixture();
const metering=encodePack(8,records);
const unrelated=encodePack(21,[counter({site:"PARK-B"})]);
const damaged=Buffer.from(metering);
damaged[decodePack(metering).items[9].offset]^=1;
const held=closeBook(openDesk([unrelated,damaged]),target);
assert.equal(held.state,"held");
assert.equal(held.blockers[0].meter,"M-OUT");
assert.equal(held.blockers[0].minute,20);
const clean=openDesk([metering,unrelated]);
const proof=issue(clean,target);
assert.equal(proof.issued,true);
assert.deepEqual(proof.certificate.accounts,[{water:"rain",intake:20,discharge:5}]);
const received=openDesk([unrelated,metering]);
assert.deepEqual(verify(received,proof.certificate),{valid:true});
assert.equal(findEvidence(received,proof.certificate,"counter").evidence.length,6);
assert.deepEqual(verify(openDesk([damaged,unrelated]),proof.certificate),{valid:false,reason:"source-changed"});

// Month-boundary carry-over: period 7's closing intake reading is missing from
// its own capsule and only reaches the desk with period 8's opening papers.
const handoverSite=target.site, handoverPurpose=target.purpose;
const handCounter=(period:number,meter:string,direction:"intake"|"discharge",minute:number,value:number)=>({
  kind:"counter" as const, site:handoverSite, period, meter, minute, value, calibration:3,
  water:"rain" as const, purpose:handoverPurpose, direction,
});
const periodSeven=[
  { kind:"approval" as const, site:handoverSite, period:7, water:"rain" as const, purpose:handoverPurpose,
    validFrom:0, validUntil:20, revision:1, maximum:1000 },
  { kind:"calibration" as const, site:handoverSite, period:7, meter:"M-IN", revision:3,
    validFrom:0, validUntil:20, numerator:1, denominator:1, direction:"intake" as const },
  { kind:"calibration" as const, site:handoverSite, period:7, meter:"M-OUT", revision:3,
    validFrom:0, validUntil:20, numerator:1, denominator:1, direction:"discharge" as const },
  { kind:"statement" as const, site:handoverSite, period:7, purpose:handoverPurpose,
    start:0, end:20, openingStock:0, closingStock:5, maximumDeficit:0 },
  handCounter(7,"M-IN","intake",0,10), handCounter(7,"M-IN","intake",10,16),
  handCounter(7,"M-OUT","discharge",0,2), handCounter(7,"M-OUT","discharge",10,6),
  handCounter(7,"M-OUT","discharge",20,7),
];
const periodEight=[
  { kind:"approval" as const, site:handoverSite, period:8, water:"rain" as const, purpose:handoverPurpose,
    validFrom:0, validUntil:20, revision:1, maximum:1000 },
  { kind:"calibration" as const, site:handoverSite, period:8, meter:"M-IN", revision:3,
    validFrom:0, validUntil:20, numerator:1, denominator:1, direction:"intake" as const },
  { kind:"calibration" as const, site:handoverSite, period:8, meter:"M-OUT", revision:3,
    validFrom:0, validUntil:20, numerator:1, denominator:1, direction:"discharge" as const },
  { kind:"statement" as const, site:handoverSite, period:8, purpose:handoverPurpose,
    start:0, end:20, openingStock:5, closingStock:12, maximumDeficit:0 },
  handCounter(8,"M-IN","intake",0,20), handCounter(8,"M-IN","intake",10,24), handCounter(8,"M-IN","intake",20,30),
  handCounter(8,"M-OUT","discharge",0,7), handCounter(8,"M-OUT","discharge",10,9), handCounter(8,"M-OUT","discharge",20,10),
];
const sevenPack=encodePack(107,periodSeven);
const eightPack=encodePack(108,periodEight);
const handoverTarget={site:handoverSite,period:7,purpose:handoverPurpose};
assert.equal(closeBook(openDesk([sevenPack]),handoverTarget).state,"held");
const carried=carryoverReport(openDesk([sevenPack,eightPack]),handoverTarget);
assert.equal(carried.state,"balanced");
assert.deepEqual(carried.lateArrivals.map(edge=>[edge.meter,edge.side,edge.status]),[["M-IN","end","carried"]]);
const replayed=reviewCarryover(openDesk([sevenPack,eightPack]),openDesk([sevenPack]),handoverTarget);
assert.equal(replayed.edges.find(edge=>edge.status==="carried")!.previouslyVisible,false);
const carriedProof=issue(openDesk([sevenPack,eightPack]),handoverTarget);
assert.ok(carriedProof.issued);
assert.deepEqual(carriedProof.certificate.sourcePacks.map(claim=>claim.pack),[107,108]);
assert.deepEqual(verify(openDesk([sevenPack]),carriedProof.certificate),{valid:false,reason:"source-changed"});

console.log(JSON.stringify({
  held:held.blockers,
  certificate:proof.certificate,
  carryover:{lateArrivals:carried.lateArrivals,missingEndpoints:carried.missingEndpoints,
    previouslyVisible:replayed.newlyVisible.map(edge=>edge.meter+":"+edge.side)},
},null,2));
