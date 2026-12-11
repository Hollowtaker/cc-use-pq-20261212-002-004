import type { Entry, Kind } from "../container/model.js";
import type { Reference } from "../container/pack.js";
import { type Desk } from "../index/receipt-desk.js";
import { readCertificate, verify } from "./certificate.js";

export type Provenance =
  | { state: "capsule-missing" | "entry-missing" | "changed-payload"; ref: Reference }
  | { state: "found"; ref: Reference; offset: number; length: number; value: Entry };

export function findReference(desk: Desk, ref: Reference): Provenance {
  const capsule = desk.capsules.get(ref.pack);
  if (!capsule) {
    return { state: "capsule-missing", ref };
  }
  const item = capsule.items.find(candidate => candidate.ref.entry === ref.entry);
  if (!item) {
    return { state: "entry-missing", ref };
  }
  if (item.ref.hash !== ref.hash) {
    return { state: "changed-payload", ref };
  }
  return { state: "found", ref, offset: item.offset, length: item.bytes, value: item.value };
}

export function findEvidence(desk: Desk, certificate: unknown, kind?: Kind) {
  const proof = readCertificate(certificate);
  const evidence = proof.evidence.map(ref => findReference(desk, ref)).filter(item =>
    item.state !== "found" || kind === undefined || item.value.kind === kind);
  return { verification: verify(desk, proof), evidence };
}
