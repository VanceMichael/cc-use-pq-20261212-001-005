import assert from "node:assert/strict";
import { collect } from "../src/observations/intake.js";
import { checkCoverage } from "../src/observations/coverage.js";
import { releaseWindow, verifyReceipt } from "../src/release/receipt.js";
import { acceptHandoffPackage, handoffWindow, traceHandoff } from "../src/release/handoff.js";
import { encodeVolume, decodeVolume } from "../src/wire/volume.js";

const window = { station: 12, start: 100, end: 140 };
const plan = { kind: "plan", ...window, interval: 10, revision: 1, band: 17 } as const;
const left = encodeVolume(2, 1, [
  plan,
  { kind: "grant", station: 12, device: 9, start: 100, end: 120, grant: 1 },
  { kind: "samples", station: 12, device: 9, grant: 1, start: 100, interval: 10, readings: [0, 3] },
]);
const right = encodeVolume(3, 2, [
  { kind: "grant", station: 12, device: 5, start: 120, end: 140, grant: 2 },
  { kind: "samples", station: 12, device: 5, grant: 2, start: 120, interval: 10, readings: [8] },
  { kind: "samples", station: 12, device: 5, grant: 2, start: 130, interval: 10, readings: [6] },
]);
const last = decodeVolume(right).pages[2];
const broken = Buffer.from(right);
broken[last.offset] ^= 1;
const coverage = checkCoverage(collect([left, broken]), window);
assert.equal(coverage.status, "partial");
assert.equal(coverage.intervals[0].end, 130);
assert.equal(coverage.gaps[0].reason, "no-sample");
const issued = releaseWindow(collect([left, right]), window);
assert.equal(issued.published, true);
assert.equal(issued.receipt.total, 17);
assert.deepEqual(verifyReceipt(collect([right, left]), issued.receipt), { verified: true });
assert.deepEqual(verifyReceipt(collect([broken, left]), issued.receipt), {
  verified: false, reason: "originals-changed",
});
console.log(JSON.stringify({ partial: coverage, receipt: issued.receipt }, null, 2));

// A range handoff is cut from the same volumes: the damaged page no longer
// blocks delivery, and the receiver can replay it without the originals.
const handed = handoffWindow(collect([left, broken]), window, 4096);
assert.equal(handed.handedOff, true);
if (!handed.handedOff) {
  throw new Error("handoff unexpectedly refused");
}
const accepted = acceptHandoffPackage(handed.handoff.bytesRead, 4096);
assert.equal(accepted.accepted, true);
assert.equal(traceHandoff(collect([left, broken]), handed.handoff.bytesRead, 4096).verified, true);
assert.deepEqual(handed.handoff.manifest.cells.map(cell => cell.status),
  ["measured", "measured", "measured", "no-sample"]);
assert.equal(handed.handoff.manifest.placeholders.length, 1);
console.log(JSON.stringify({ handoff: handed.handoff.manifest }, null, 2));
