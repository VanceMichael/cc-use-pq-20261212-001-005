import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cli } from "../src/archive-cli.js";
import { collect } from "../src/observations/intake.js";
import { convertVolume, transferWindow } from "../src/release/export.js";
import { locateOrigins, reportInventory, traceReceipt } from "../src/release/provenance.js";
import { parseReceipt, releaseWindow, verifyReceipt } from "../src/release/receipt.js";
import { decodeVolume, encodeVolume } from "../src/wire/volume.js";
import { complete, correction, grant, plan, samples, window } from "./fixtures.js";

test("handoff between versions and independent corrections can be reverified by reconstructing the archive", () => {
  const first = encodeVolume(4, 1, [plan(), grant({ end: 140 }), samples([4, 7])]);
  const second = encodeVolume(2, 2, [
    grant({ device: 29, grant: 7, start: 140 }),
    samples([7, 3], { device: 29, grant: 7, start: 140 }),
    correction({ device: 29, grant: 7, tick: 150, before: 3, after: 7 }),
  ]);
  const original = collect([first, second, second]);
  const release = releaseWindow(original, window);
  assert.equal(release.published, true);
  assert.equal(release.receipt.total, 25);
  assert.equal(release.receipt.bandReached, true);
  assert.equal(release.receipt.summary.firstPeakAt, 130);
  assert.deepEqual(release.receipt.summary.devices, [21, 29]);
  assert.deepEqual(release.receipt.volumes.map(v => v.volume), [2, 4]);
  assert.deepEqual(release.receipt.evidence.map(r => [r.volume, r.sequence]),
    [[2, 1], [2, 2], [2, 3], [4, 1], [4, 2], [4, 3]]);
  const reread = JSON.parse(JSON.stringify(release.receipt));
  assert.deepEqual(parseReceipt(reread), release.receipt);
  const receiver = collect([second, first]);
  assert.deepEqual(verifyReceipt(receiver, reread), { verified: true });
  assert.equal(traceReceipt(receiver, reread).locations[2].status, "found");
});

test("a truncated sample page prevents release without masking independent archive records", () => {
  const bad = complete();
  const last = decodeVolume(bad).pages[2];
  bad[last.offset] ^= 1;
  const backup = encodeVolume(22, 1, [plan({ station: 18 }), grant({ station: 18 }), samples([3, 4, 0, 17], { station: 18 })]);
  const collection = collect([bad, backup]);
  const held = releaseWindow(collection, window);
  assert.equal(held.published, false);
  assert.equal(held.coverage.status, "unmeasured");
  assert.equal(held.coverage.gaps[0].reason, "no-sample");
  const released = releaseWindow(collection, { ...window, station: 18 });
  assert.equal(released.published, true);
  assert.equal(released.receipt.total, 24);
  const report = reportInventory(collection);
  assert.deepEqual(report.stations, [17, 18]);
  assert.equal(report.volumes[0].pageCount, 3);
  assert.equal(report.volumes[1].damagedPages[0].reason, "checksum");
  assert.deepEqual(verifyReceipt(collect([backup, bad]), released.receipt), { verified: true });
});

test("receipt bytes and archived source identity are both required", () => {
  const archive = collect([complete()]);
  const released = releaseWindow(archive, window);
  assert.equal(released.published, true);
  const proof = released.receipt;
  assert.deepEqual(verifyReceipt(archive, { ...proof, total: proof.total + 1 }), { verified: false, reason: "receipt-format" });
  assert.deepEqual(verifyReceipt(archive, { ...proof, evidence: [] }), { verified: false, reason: "receipt-format" });
  assert.deepEqual(verifyReceipt(archive, { ...proof, extras: "" }), { verified: false, reason: "receipt-format" });
  assert.deepEqual(verifyReceipt(archive, { ...proof, volumes: [...proof.volumes, ...proof.volumes] }),
    { verified: false, reason: "receipt-format" });
  const unknown = encodeVolume(200, 1, [plan({ station: 30 }), grant({ station: 30 })]);
  assert.deepEqual(verifyReceipt(collect([complete(), unknown]), proof),
    { verified: false, reason: "originals-changed" });
  assert.deepEqual(verifyReceipt(collect([]), proof), { verified: false, reason: "originals-changed" });
  const differentEncoding = collect([encodeVolume(100, 2, [plan(), grant(), samples()])]);
  assert.deepEqual(verifyReceipt(differentEncoding, proof), { verified: false, reason: "originals-changed" });
});

test("original location readback distinguishes absent, corrupted and substituted record", () => {
  const base = decodeVolume(complete());
  const refs = base.pages.map(page => page.ref);
  const invalid = complete();
  invalid[base.pages[0].offset] ^= 1;
  const identical = locateOrigins(collect([complete()]), refs);
  assert.ok(identical[0].status === "found");
  assert.equal(identical[0].station, 17);
  assert.equal(identical[0].byteEnd - identical[0].byteStart, 15);
  assert.equal(identical[2].status, "found");
  assert.equal(locateOrigins(collect([]), refs)[0].status, "missing-volume");
  assert.equal(locateOrigins(collect([invalid]), refs)[0].status, "missing-page");
  const replacement = encodeVolume(100, 1, [plan({ revision: 3 }), grant(), samples()]);
  assert.equal(locateOrigins(collect([replacement]), refs)[0].status, "digest-changed");
});

test("lossless transfer keeps authority and explicit gaps, enforcing the exact byte cap", () => {
  const original = encodeVolume(100, 2, [plan(), grant(), samples([0, 12, null, 7])]);
  const unrelated = encodeVolume(102, 2, [plan({ station: 29 }), grant({ station: 29 })]);
  const archive = collect([unrelated, original]);
  const exact = transferWindow(archive, window, 1, original.length);
  assert.equal(exact.packaged, true);
  assert.equal(exact.result.bytes, original.length);
  assert.deepEqual(exact.result.originalVolumeIds, [100]);
  const converted = decodeVolume(exact.result.files[0]);
  assert.equal(converted.version, 1);
  assert.deepEqual(converted.pages.map(page => page.record), decodeVolume(original).pages.map(page => page.record));
  assert.deepEqual(transferWindow(archive, window, 1, original.length - 1), { packaged: false, reason: "limit" });
  assert.deepEqual(transferWindow(archive, { ...window, station: 99 }, 1, original.length),
    { packaged: false, reason: "no-sources" });
});

test("damaged and unrepresentable records obstruct conversion as separate reasons", () => {
  const original = encodeVolume(30, 2, [plan(), grant(), samples(), correction()]);
  const offset = decodeVolume(original).pages[1].offset;
  original[offset] ^= 1;
  const archive = collect([original]);
  const result = convertVolume(archive.originals.get(30)!, 1);
  assert.deepEqual(result, { ok: false, blocked: [
    { sequence: 2, reason: "original-page-invalid" }, { sequence: 4, reason: "unrepresentable-correction" },
  ] });
  assert.deepEqual(transferWindow(archive, window, 1, 1000), {
    packaged: false, reason: "cannot-convert", volume: 30,
  });
  assert.deepEqual(convertVolume(archive.originals.get(30)!, 2), { ok: false, blocked: [
    { sequence: 2, reason: "original-page-invalid" },
  ] });
});

test("public CLI compares revisions and refuses to overwrite a converted file", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "rain-archive-"));
  try {
    const first = join(sandbox, "first.rawd");
    const second = join(sandbox, "sec.rawd");
    const target = join(sandbox, "out.rawd");
    const receiptFile = join(sandbox, "release.json");
    const before = complete();
    await writeFile(first, before);
    await writeFile(second, encodeVolume(300, 2, [correction()]));
    const windowArgs = ["17", "120", "160"];
    const comparison = await cli(["compare", ...windowArgs, first, "--", first, second]);
    assert.deepEqual(comparison, {
      comparable: true, difference: 12, left: "complete", right: "complete",
      changes: [{ tick: 130, left: 3, right: 15, difference: 12 }],
    });
    assert.deepEqual(await cli(["convert", "100", "2", target, first]),
      { ok: true, records: 3, bytes: before.length });
    assert.equal(decodeVolume(await readFile(target)).version, 2);
    await assert.rejects(cli(["convert", "100", "1", target, first]), { code: "EEXIST" });
    const release = releaseWindow(collect([before]), window);
    assert.ok(release.published);
    await writeFile(receiptFile, JSON.stringify(release.receipt));
    assert.deepEqual(await cli(["verify", receiptFile, first]), { verified: true });
    await assert.rejects(cli(["coverage", "17", "120", "120", first]), /invalid observation window/);
    await assert.rejects(cli(["inventory", sandbox]), /file exceeds/);
    await assert.rejects(cli(["compare", ...windowArgs, first]), /separate/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
