import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { periodNumber, purposeName, siteId } from "./container/model.js";
import { accountTimeline } from "./balance/stocktake.js";
import { eligibilityCalendar } from "./balance/calendar.js";
import { retentionInventory } from "./index/retention.js";
import { investigate } from "./dispatch/source-variance.js";
import { closeBook, carryoverReport } from "./balance/book.js";
import { reviewCarryover } from "./balance/carryover.js";
import { authorityBreaks, type Selection } from "./balance/permissions.js";
import { issue, verify } from "./dispatch/certificate.js";
import { compareBooks } from "./dispatch/comparison.js";
import { findEvidence } from "./dispatch/provenance.js";
import { loadCapsules, readBounded } from "./index/bounded-files.js";
import { byKind, inventory, openDesk } from "./index/receipt-desk.js";

function selection(args: string[]): Selection {
  if (!args[1] || !/^[1-9][0-9]{0,5}$/u.test(args[1])) {
    throw new RangeError("invalid ledger period");
  }
  return {
    site: siteId(args[0]),
    period: periodNumber(Number(args[1])),
    purpose: purposeName(args[2]),
  };
}

function boundaries(args: string[]) {
  if (!args[3] || !args[4] || args.slice(3, 5).some(x => !/^(0|[1-9][0-9]{0,4})$/u.test(x))) {
    throw new RangeError("provide the first and last minute of the reporting range");
  }
  const start = Number(args[3]);
  const end = Number(args[4]);
  if (start < 0 || end > 44_640 || end <= start) {
    throw new RangeError("invalid reporting range");
  }
  return { start, end };
}

export const HELP = [
  "inventory CAPSULE...",
  "ledger|timeline|issue SITE PERIOD PURPOSE CAPSULE...",
  "carryover SITE PERIOD PURPOSE CAPSULE...",
  "carryover-review SITE PERIOD PURPOSE PREVIOUS_CAPSULE... -- CURRENT_CAPSULE...",
  "permission-days|calendar SITE PERIOD PURPOSE START END CAPSULE...",
  "save SITE PERIOD PURPOSE OUTPUT CAPSULE...",
  "verify|prove CERTIFICATE CAPSULE...",
  "retention SITE PERIOD[,PERIOD...] CAPSULE...",
  "compare|inspect SITE PERIOD PURPOSE BEFORE... -- AFTER...",
].join("\n");

export async function cli(values: string[]) {
  const [command, ...args] = values;
  if (command === "inventory") {
    return inventory(openDesk(await loadCapsules(args)));
  }
  if (command === "verify" || command === "prove") {
    if (!args[0]) {
      throw new RangeError("provide a certificate");
    }
    const bytes = await readBounded(args[0], 8 * 1024 * 1024);
    const proof = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const desk = openDesk(await loadCapsules(args.slice(1)));
    return command === "verify" ? verify(desk, proof) : findEvidence(desk, proof);
  }
  if (command === "retention") {
    if (!args[1] || !/^[1-9][0-9]{0,5}(,[1-9][0-9]{0,5})*$/u.test(args[1])) {
      throw new RangeError("provide comma-separated periods");
    }
    const desk = openDesk(await loadCapsules(args.slice(2)));
    return retentionInventory(desk, { site: siteId(args[0]), periods: args[1].split(",").map(Number) });
  }
  if (command === "compare" || command === "inspect") {
    const target = selection(args);
    const separator = args.indexOf("--", 3);
    if (separator <= 3 || separator === args.length - 1 || args.slice(separator + 1).includes("--")) {
      throw new RangeError("separate the before and after capsule files using --");
    }
    const before = openDesk(await loadCapsules(args.slice(3, separator)));
    const after = openDesk(await loadCapsules(args.slice(separator + 1)));
    return command === "compare" ? compareBooks(before, after, target) : investigate(before, after, target);
  }
  if (command === "carryover-review") {
    const target = selection(args);
    const separator = args.indexOf("--", 3);
    if (separator <= 3 || separator === args.length - 1 || args.slice(separator + 1).includes("--")) {
      throw new RangeError("separate the previous and current capsule files using --");
    }
    const previous = openDesk(await loadCapsules(args.slice(3, separator)));
    const current = openDesk(await loadCapsules(args.slice(separator + 1)));
    return reviewCarryover(current, previous, target);
  }
  if (command === "carryover") {
    const target = selection(args);
    const desk = openDesk(await loadCapsules(args.slice(3)));
    return carryoverReport(desk, target);
  }
  if (command === "permission-days" || command === "calendar") {
    const target = selection(args);
    const { start, end } = boundaries(args);
    const desk = openDesk(await loadCapsules(args.slice(5)));
    if (command === "calendar") {
      return eligibilityCalendar(desk, target, start, end);
    }
    return { target, edges: authorityBreaks(byKind(desk, target.site, target.period, "approval"), target, start, end) };
  }
  if (command === "ledger" || command === "timeline" || command === "issue" || command === "save") {
    const target = selection(args);
    const desk = openDesk(await loadCapsules(args.slice(command === "save" ? 4 : 3)));
    if (command === "ledger") {
      return closeBook(desk, target);
    }
    if (command === "timeline") {
      return accountTimeline(desk, target);
    }
    const result = issue(desk, target);
    if (command === "save" && result.issued) {
      await writeFile(args[3], JSON.stringify(result.certificate, null, 2) + "\n", { flag: "wx" });
    }
    return result;
  }
  throw new RangeError(HELP);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.stdout.write(JSON.stringify(await cli(process.argv.slice(2)), null, 2) + "\n");
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  }
}
