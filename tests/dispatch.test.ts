import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issue, readCertificate, verify } from "../src/dispatch/certificate.js";
import { findEvidence, findReference } from "../src/dispatch/provenance.js";
import { compareBooks } from "../src/dispatch/comparison.js";
import { investigate } from "../src/dispatch/source-variance.js";
import { packageClaims } from "../src/dispatch/transfer.js";
import { decodePack, encodePack } from "../src/container/pack.js";
import { openDesk } from "../src/index/receipt-desk.js";
import { cli } from "../src/water-ledger.js";
import { approval, complete, counter, fixture, statement, target } from "./fixtures.js";

test("certificates replay the independent intake and discharge evidence", () => {
  const bytes = complete();
  const desk = openDesk([bytes, bytes]);
  const result = issue(desk, target);
  assert.ok(result.issued);
  const parsed = readCertificate(JSON.parse(JSON.stringify(result.certificate)));
  assert.deepEqual(parsed, result.certificate);
  assert.deepEqual(parsed.accounts, [{ water:"rain",intake:20,discharge:5 }]);
  assert.equal(parsed.opening, 3);
  assert.equal(parsed.closing, 18);
  assert.equal(parsed.deficit, 0);
  assert.equal(parsed.sourcePacks.length, 1);
  assert.equal(parsed.evidence.length, 10);
  assert.deepEqual(verify(openDesk([bytes]), parsed), { valid:true });
  const proof = findEvidence(openDesk([bytes]), parsed, "counter");
  assert.deepEqual(proof.verification, { valid:true });
  assert.equal(proof.evidence.length, 6);
  for (const row of proof.evidence) {
    assert.ok(row.state === "found");
    assert.deepEqual(JSON.parse(bytes.subarray(row.offset,row.offset+row.length).toString()), row.value);
  }
});

test("a changed declaration or digest cannot be reused to validate an old certificate", () => {
  const old = openDesk([complete()]);
  const result = issue(old, target);
  assert.ok(result.issued);
  const proof = result.certificate;
  assert.deepEqual(verify(old, { ...proof, deficit:1 }), { valid:false,reason:"bad-certificate" });
  assert.deepEqual(verify(old, { ...proof, irrelevant:"foo" }), { valid:false,reason:"bad-certificate" });
  assert.deepEqual(verify(old, { ...proof, evidence: proof.evidence.toReversed() }),
    { valid:false,reason:"bad-certificate" });
  const changed = encodePack(8, fixture().map(x=>x.kind==="statement"?statement({closingStock:19}):x));
  assert.deepEqual(verify(openDesk([changed]), proof), { valid:false,reason:"source-changed" });
  assert.deepEqual(verify(openDesk([]), proof), { valid:false,reason:"source-changed" });
});

test("another site does not become evidence unless the original capsule itself changes", () => {
  const base = complete();
  const extra = encodePack(52, [counter({ site:"PARK-X" })]);
  const baseline = issue(openDesk([base]), target);
  assert.ok(baseline.issued);
  assert.deepEqual(verify(openDesk([base, extra]), baseline.certificate), { valid:true });
  const newSource = encodePack(8, [...fixture(), counter({ site:"PARK-X" })]);
  assert.deepEqual(verify(openDesk([newSource]), baseline.certificate), { valid:false,reason:"source-changed" });
  const retained = findEvidence(openDesk([newSource]), baseline.certificate);
  assert.equal(retained.evidence.every(found=>found.state==="found"),true);
  assert.deepEqual(retained.verification,{valid:false,reason:"source-changed"});
});

test("source lookup distinguishes a changed payload from damaged and absent material", () => {
  const original = complete();
  const refs = decodePack(original).items.map(row=>row.ref);
  assert.equal(findReference(openDesk([]),refs[0]).state,"capsule-missing");
  const damaged = Buffer.from(original);
  const page = decodePack(damaged).items[0];
  damaged[page.offset] ^= 1;
  assert.equal(findReference(openDesk([damaged]),refs[0]).state,"entry-missing");
  const changed = encodePack(8, [approval({ maximum:12 }), ...fixture().slice(1)]);
  assert.equal(findReference(openDesk([changed]),refs[0]).state,"changed-payload");
  assert.equal(findReference(openDesk([changed]),refs[1]).state,"found");
});

test("full-file claims use a strict byte budget and don't substitute a partial capsule", () => {
  const first = complete();
  const supplemental = encodePack(9,[counter({site:"PARK-X"}),counter({minute:10,value:16})]);
  const other = encodePack(11,[counter({site:"PARK-B"})]);
  const desk = openDesk([first,supplemental,other]);
  const issued = issue(desk,target);
  assert.ok(issued.issued);
  const total = first.length+supplemental.length;
  const result = packageClaims(desk,issued.certificate,[other,first,supplemental,first],total);
  assert.ok(result.ready);
  assert.deepEqual(result.transfer.materials.map(x=>x.pack),[8,9]);
  assert.equal(result.transfer.bytes,total);
  assert.deepEqual(verify(openDesk(result.transfer.materials.map(x=>x.bytes)), issued.certificate),{valid:true});
  assert.deepEqual(packageClaims(desk,issued.certificate,[first,supplemental],total-1),
    {ready:false,reason:"not-enough-space"});
  assert.deepEqual(packageClaims(desk,issued.certificate,[other,supplemental],total),
    {ready:false,reason:"different-source"});
  assert.deepEqual(packageClaims(desk,{...issued.certificate,opening:0},[first,supplemental],total),
    {ready:false,reason:"invalid-certificate"});
  assert.throws(()=>packageClaims(desk,issued.certificate,[first],0),/invalid delivery/);
  assert.throws(()=>packageClaims(desk,issued.certificate,Array(41).fill(first),total),/archive budget/);
});

test("comparison reports accepted differences without representing an invalid book as zero", () => {
  const prior = openDesk([complete()]);
  const alternate = fixture().map(x=>x.kind==="counter"&&x.meter==="M-IN"&&x.minute===20
    ? counter({ minute:20, value:22 }): x.kind==="statement" ? statement({ closingStock:22 }) : x);
  const next = openDesk([encodePack(12,alternate)]);
  const diff = compareBooks(prior,next,target);
  assert.equal(diff.before,"balanced");
  assert.equal(diff.after,"balanced");
  assert.deepEqual(diff.accounts,[{water:"rain",intake:4,discharge:0}]);
  assert.deepEqual(diff.changed.map(r=>[r.meter,r.start,r.end,r.before?.quantity,r.after?.quantity]),[["M-IN",10,20,8,12]]);
  const held = openDesk([encodePack(3,alternate.filter(row=>row.kind!=="counter"||row.meter!=="M-OUT"||row.minute!==20))]);
  const blocked = compareBooks(prior,held,target);
  assert.equal(blocked.after,"held");
  assert.deepEqual(blocked.accounts,[]);
  assert.ok(blocked.afterBlockers.some(b=>b.code==="gap"));
  assert.ok(blocked.changed.some(r=>r.meter==="M-OUT"&&r.after===null));
});

test("semantic source comparisons retain meaningful changes independent of pack IDs", () => {
  const before = openDesk([complete()]);
  const replica = openDesk([encodePack(999,fixture())]);
  assert.deepEqual(investigate(before,replica,target).changed,[]);
  const conflicting = encodePack(4,[counter({minute:10,value:15})]);
  const targeted = investigate(before,openDesk([complete(),conflicting]),target);
  assert.equal(targeted.previousState,"balanced");
  assert.equal(targeted.currentState,"held");
  assert.equal(targeted.changed.length,1);
  assert.match(targeted.changed[0].key,/M-IN/);
  assert.equal(targeted.changed[0].appeared.length,1);
  assert.deepEqual(targeted.changed[0].disappeared,[]);
});

test("public commands save a certificate only after a complete close and leave existing files intact", async () => {
  const folder=await mkdtemp(join(tmpdir(),"water-book-"));
  try {
    const clean=join(folder,"clean.wlc");
    const changed=join(folder,"damaged.wlc");
    const proof=join(folder,"proof.json");
    const targetArgs=[target.site,String(target.period),target.purpose];
    const source=complete();
    await writeFile(clean,source);
    const incomplete=Buffer.from(source);
    incomplete[decodePack(source).items[9].offset]^=1;
    await writeFile(changed,incomplete);
    await cli(["save",...targetArgs,proof,changed]);
    await assert.rejects(readFile(proof),{code:"ENOENT"});
    await cli(["save",...targetArgs,proof,clean]);
    assert.deepEqual(await cli(["verify",proof,clean]),{valid:true});
    assert.deepEqual(await cli(["verify",proof,changed]),{valid:false,reason:"source-changed"});
    await assert.rejects(cli(["save",...targetArgs,proof,clean]),{code:"EEXIST"});
    await assert.rejects(cli(["compare",...targetArgs,clean]),/separate/);
    await assert.rejects(cli(["inventory",folder]),/byte budget/);
    await assert.rejects(cli(["ledger",target.site,"0",target.purpose,clean]),/invalid ledger period/);
    assert.equal(readCertificate(JSON.parse(await readFile(proof,"utf8"))).closing,18);
  } finally {
    await rm(folder,{recursive:true,force:true});
  }
});
