import assert from "node:assert/strict";
import test from "node:test";
import { CAPS, decodePack, encodePack, fingerprint } from "../src/container/pack.js";
import { parseEntry } from "../src/container/model.js";
import { openDesk, byKind, inventory, DESK_LIMITS } from "../src/index/receipt-desk.js";
import { approval, counter, fixture, complete, target } from "./fixtures.js";

const TRAILER = 36;
const ENTRY = 44;

function recheck(bytes: Buffer): void {
  const start = bytes.readUInt32LE(8);
  const end = bytes.length - TRAILER;
  fingerprint(bytes.subarray(start, end)).copy(bytes, end + 4);
}

test("directory locators re-open exact meaningful ranges", () => {
  const bytes = complete();
  const pack = decodePack(bytes);
  assert.equal(pack.pack, 8);
  assert.equal(pack.digest, fingerprint(bytes).toString("hex"));
  assert.deepEqual(pack.items.map(item => item.value), fixture());
  assert.deepEqual(pack.faults, []);
  const source = pack.items[4];
  const encoded = bytes.subarray(source.offset, source.offset + source.bytes);
  assert.deepEqual(JSON.parse(encoded.toString()), counter());
  assert.equal(fingerprint(encoded).toString("hex"), source.ref.hash);
  assert.equal(source.ref.entry, 5);
});

test("wrong signature and incomplete directory are rejected before any items are returned", () => {
  const valid = complete();
  for (const take of [0, 2, 15, 40, valid.length - 1]) {
    assert.throws(() => decodePack(valid.subarray(0, take)), RangeError);
  }
  const version = Buffer.from(valid);
  version[3]++;
  assert.throws(() => decodePack(version), /unrecognised/);
  const shifted = Buffer.from(valid);
  shifted.writeUInt32LE(0xffffffff, 8);
  assert.throws(() => decodePack(shifted), /directory lies/);
  const count = Buffer.from(valid);
  count.writeUInt32LE(CAPS.items + 1, 12);
  assert.throws(() => decodePack(count), /directory lies/);
});

test("one damaged payload is isolated, but directory damage blocks the entire capsule", () => {
  const bad = complete();
  const index = decodePack(bad).items[5];
  bad[index.offset] ^= 1;
  const recovered = decodePack(bad);
  assert.deepEqual(recovered.faults, [{ id: index.ref.entry, offset: index.offset, error: "payload-hash" }]);
  assert.equal(recovered.items.length, 9);
  assert.equal(recovered.items[5].ref.entry, 7);
  bad[bad.readUInt32LE(8) + 8] ^= 1;
  assert.throws(() => decodePack(bad), /unverified capsule directory/);
});

test("valid directory seal does not allow overlapping or out-of-bounds ranges", () => {
  const pack = complete();
  const dir = pack.readUInt32LE(8);
  const first = pack.readUInt32LE(dir + 4);
  pack.writeUInt32LE(first + 1, dir + ENTRY + 4);
  pack.writeUInt32LE(40, dir + ENTRY + 8);
  pack.writeUInt32LE(0xffffffff, dir + 2 * ENTRY + 8);
  recheck(pack);
  const seen = decodePack(pack);
  assert.deepEqual(seen.faults.map(item => [item.id, item.error]),
    [[1, "overlap"], [2, "overlap"], [3, "locator"]]);
  assert.equal(seen.items.length, 7);
  assert.equal(seen.items[0].ref.entry, 4);
});

test("ambiguous row identifiers make the authenticated directory unusable", () => {
  const valid = complete();
  const dir = valid.readUInt32LE(8);
  valid.writeUInt16LE(1, dir + ENTRY);
  recheck(valid);
  assert.throws(() => decodePack(valid), /duplicate or absent/);
  const orig = complete();
  orig.writeUInt16LE(0, dir);
  recheck(orig);
  assert.throws(() => decodePack(orig), /duplicate or absent/);
});

test("unknown entry type fails closed even when every byte is covered by a checksum", () => {
  const actual = complete();
  actual.writeUInt8(17, actual.readUInt32LE(8) + 2);
  recheck(actual);
  const loaded = decodePack(actual);
  assert.deepEqual(loaded.faults, [{ id: 1, offset: 16, error: "payload-record" }]);
  assert.equal(loaded.items[0].value.kind, "calibration");
});

test("a changed JSON value must pass the published type and canonical spelling rules", () => {
  const bytes = encodePack(7, [counter()]);
  const p = decodePack(bytes).items[0];
  const data = bytes.subarray(p.offset, p.offset + p.bytes);
  data[0] = 0xff;
  fingerprint(data).copy(bytes, bytes.readUInt32LE(8) + 12);
  recheck(bytes);
  assert.deepEqual(decodePack(bytes).faults.map(item => item.error), ["payload-record"]);
  assert.throws(() => parseEntry("counter", { ...counter(), value: "10" }), /value/);
  assert.throws(() => parseEntry("counter", { ...counter(), extra: 5 }), /fields/);
  assert.throws(() => parseEntry("approval", { ...approval(), validUntil: 0 }), /empty validity/);
  assert.throws(() => parseEntry("counter", { ...counter(), meter: "foo" }), /identifier/);
  assert.throws(() => parseEntry("approval", { ...approval(), water: "sea" }), /water/);
  assert.throws(() => parseEntry("counter", { ...counter(), period: 0 }), /period/);
});

test("only exact physical duplicates are merged; conflicting originals do not poison other packs", () => {
  const first = complete();
  const conflict = encodePack(8, [counter({ value: 8 })]);
  const other = encodePack(9, [counter({ site: "PARK-B", period: 8 })]);
  const desk = openDesk([first, other, conflict, other, Buffer.from("receipt")]);
  assert.deepEqual(inventory(desk).sites, [{ site: "PARK-B", periods: [8] }]);
  assert.equal(byKind(desk, target.site, target.period, "counter").length, 0);
  assert.equal(desk.copies.get(9), 1);
  assert.deepEqual(Array.from(desk.capsules.keys()), [9]);
  assert.deepEqual(desk.failures.map(item => [item.file, item.code]),
    [[0, "conflicting-capsules"], [2, "conflicting-capsules"], [4, "unreadable"]]);
});

test("limits bound input fan-in, total bytes and all indexed items", () => {
  assert.throws(() => openDesk(Array(41).fill(complete())), /volume budget/);
  const chunk = Buffer.alloc(6 * 1024 * 1024);
  assert.throws(() => openDesk([chunk, chunk, chunk, chunk]), /volume budget/);
  assert.throws(() => encodePack(1, Array(1601).fill(approval())), /too many entries/);
  const many = Array.from({ length: 11 }, (_, i) => encodePack(i + 1, Array(1600).fill(approval())));
  assert.ok(many.reduce((sum, entry) => sum + entry.length, 0) < DESK_LIMITS.bytes);
  assert.throws(() => openDesk(many), /too many usable entries/);
});
