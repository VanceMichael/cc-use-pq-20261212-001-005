import assert from "node:assert/strict";
import test from "node:test";
import { checkCoverage, type AvailableCoverage } from "../src/observations/coverage.js";
import { collect } from "../src/observations/intake.js";
import { encodeHandoffPackage, acceptHandoffPackage, decodeHandoffPackage, handoffWindow, traceHandoff } from "../src/release/handoff.js";
import { decodeVolume, encodeVolume } from "../src/wire/volume.js";
import { grant, plan, samples, window } from "./fixtures.js";

function covered(archiveInputs: Buffer[]): AvailableCoverage {
  const report = checkCoverage(collect(archiveInputs), window);
  assert.ok(report.status === "complete" || report.status === "partial" || report.status === "unmeasured");
  return report;
}

function handoffsOf(): Buffer {
  return encodeVolume(12, 2, [
    // Unrelated station fills most of the volume.
    plan({ station: 90, start: 0, end: 10_000, interval: 10, revision: 1 }),
    grant({ station: 90, start: 0, end: 10_000, device: 1, grant: 1 }),
    ...Array.from({ length: 120 }, (_, index) =>
      samples(Array.from({ length: 60 }, (_, cell) => cell % 5), {
        station: 90, device: 1, grant: 1, start: index * 600, interval: 10,
      })),
    // Two devices hold authority over the same stretch of the requested window.
    grant({ device: 22, grant: 9, start: 130, end: 150 }),
    samples([7, 7], { device: 22, grant: 9, start: 130 }),
  ]);
}

function competingArchive() {
  const primary = encodeVolume(11, 1, [plan(), grant(), samples([0, 3, 5, 10])]);
  const damaged = handoffsOf();
  const unrelated = decodeVolume(damaged);
  const victim = unrelated.pages.find(page => page.record.kind === "samples" && page.record.station === 90)!;
  damaged[victim.offset] ^= 1;
  return collect([primary, damaged]);
}

test("range handoff reproduces the station's window with competing devices and a damaged unrelated page", () => {
  const archive = competingArchive();
  const original = covered([encodeVolume(11, 1, [plan(), grant(), samples([0, 3, 5, 10])]), handoffsOf()]);
  assert.deepEqual(original.gaps, [{ start: 130, end: 150, count: 2, reason: "handoff-conflict" }]);

  const result = handoffWindow(archive, window, 1024 * 1024);
  assert.equal(result.handedOff, true);
  if (!result.handedOff) {
    return;
  }
  assert.ok(result.handoff.bytes <= 1024 * 1024);
  assert.equal(result.handoff.bytesRead.length, result.handoff.bytes);
  assert.deepEqual(result.handoff.manifest.files.map(file => file.volume), [11, 12]);

  // The receiver holds only this package, not the originals.
  const acceptance = acceptHandoffPackage(result.handoff.bytesRead, 1024 * 1024);
  assert.equal(acceptance.accepted, true);
  const manifest = decodeHandoffPackage(result.handoff.bytesRead).manifest;
  assert.ok(manifest.coverage.status === "partial");
  if (manifest.coverage.status === "partial") {
    assert.deepEqual(manifest.coverage.gaps, original.gaps);
  }
  assert.deepEqual(manifest.handoffs, [
    { start: 120, end: 130, authority: "authorised", devices: [21] },
    { start: 130, end: 150, authority: "handoff-conflict", devices: [21, 22] },
    { start: 150, end: 160, authority: "authorised", devices: [21] },
  ]);
  // The unmeasured stretch stays visibly absent rather than becoming zero.
  assert.deepEqual(manifest.cells.map(cell => cell.status),
    ["measured", "handoff-conflict", "handoff-conflict", "measured"]);
  assert.equal(manifest.cells[1].reading, null);
  assert.deepEqual(manifest.cells.map(cell => cell.reading), [0, null, null, 10]);

  // The large unrelated station is left behind even though it shares volume 12.
  assert.equal(manifest.pages.filter(page => page.original.volume === 12).length, 2);
  assert.deepEqual(manifest.pages.filter(page => page.original.volume === 12).map(page => page.kind),
    ["grant", "samples"]);
  assert.equal(manifest.pages.some(page => page.original.volume === 12
    && page.original.sequence < 120), false);
});

test("a holder of the original volumes can trace every cited byte range", () => {
  const archive = competingArchive();
  const result = handoffWindow(archive, window, 1024 * 1024);
  assert.equal(result.handedOff, true);
  if (!result.handedOff) {
    return;
  }
  const trace = traceHandoff(archive, result.handoff.bytesRead, 1024 * 1024);
  assert.equal(trace.verified, true);
  assert.ok(trace.pages.length > 0);
  for (const page of trace.pages) {
    assert.equal(page.status, "found", JSON.stringify(page));
    if (page.status === "found") {
      assert.ok(page.byteEnd > page.byteStart);
    }
  }
  assert.deepEqual(trace.placeholders.map(page => [page.status, page.reason]), [["found", "checksum"]]);
});

test("a damaged page inside the covered window stays an explicit gap in the handoff", () => {
  const damaged = encodeVolume(41, 2, [plan(), grant(), samples([0, 3, null, 7])]);
  const volume = decodeVolume(damaged);
  const samplePage = volume.pages.find(page => page.record.kind === "samples")!;
  damaged[samplePage.offset] ^= 1;
  const archive = collect([damaged]);
  const original = covered([damaged]);
  assert.deepEqual(original.gaps, [{ start: 120, end: 160, count: 4, reason: "no-sample" }]);

  const result = handoffWindow(archive, window, 4096);
  assert.equal(result.handedOff, true);
  if (!result.handedOff) {
    return;
  }
  assert.equal(acceptHandoffPackage(result.handoff.bytesRead, 4096).accepted, true);
  assert.deepEqual(result.handoff.manifest.cells.map(cell => [cell.status, cell.reading]), [
    ["no-sample", null], ["no-sample", null], ["no-sample", null], ["no-sample", null],
  ]);
  assert.equal(result.handoff.manifest.placeholders.length, 1);
  assert.equal(result.handoff.manifest.placeholders[0].reason, "checksum");
  assert.equal(traceHandoff(archive, result.handoff.bytesRead, 4096).verified, true);
});

test("the actual package bytes must fit the caller's limit", () => {
  const archive = collect([encodeVolume(51, 2, [plan(), grant(), samples([0, 3, 5, 10])])]);
  const first = handoffWindow(archive, window, 4096);
  assert.equal(first.handedOff, true);
  if (!first.handedOff) {
    return;
  }
  const exact = first.handoff.bytes;
  assert.deepEqual(handoffWindow(archive, window, exact - 1), { handedOff: false, reason: "limit" });
  const fits = handoffWindow(archive, window, exact);
  assert.equal(fits.handedOff, true);
  if (fits.handedOff) {
    assert.equal(fits.handoff.bytes, exact);
  }
  assert.deepEqual(acceptHandoffPackage(first.handoff.bytesRead, exact - 1), {
    accepted: false, reason: "over-limit", diagnostic: "handoff package exceeds the byte limit",
  });
});

test("a package that turns a missing reading into zero is refused", () => {
  const archive = collect([encodeVolume(61, 2, [plan(), grant(), samples([0, null, 5, 10])])]);
  const result = handoffWindow(archive, window, 4096);
  assert.equal(result.handedOff, true);
  if (!result.handedOff) {
    return;
  }
  const decoded = decodeHandoffPackage(result.handoff.bytesRead);
  const { checksum, ...body } = decoded.manifest;
  void checksum;
  const forged = {
    ...body,
    cells: body.cells.map((cell, index) => index === 1
      ? { ...cell, status: "measured" as const, reading: 0 }
      : cell),
  };
  const acceptance = acceptHandoffPackage(encodeHandoffPackage(forged, decoded.payloads));
  assert.equal(acceptance.accepted, false);
  assert.equal(acceptance.accepted ? "" : acceptance.reason, "inconsistent");

  // A different unrelated total cannot be passed off either.
  const invented = { ...body, coverage: { ...body.coverage, total: 1 } };
  assert.equal(acceptHandoffPackage(encodeHandoffPackage(invented, decoded.payloads)).accepted, false);
});

test("tampered payload bytes are refused before any window decision is trusted", () => {
  const archive = collect([encodeVolume(71, 1, [plan(), grant(), samples([0, 3, 5, 10])])]);
  const result = handoffWindow(archive, window, 4096);
  assert.equal(result.handedOff, true);
  if (!result.handedOff) {
    return;
  }
  const tampered = Buffer.from(result.handoff.bytesRead);
  tampered[tampered.length - 1] ^= 1;
  const acceptance = acceptHandoffPackage(tampered);
  assert.equal(acceptance.accepted, false);
  assert.equal(acceptance.accepted ? "" : acceptance.reason, "package-format");
});

test("a package without a covering plan still hands over the evidence it has", () => {
  const archive = collect([encodeVolume(81, 1, [plan({ start: 120, end: 150 }), grant(), samples([0, 3, 5])])]);
  const result = handoffWindow(archive, window, 4096);
  assert.equal(result.handedOff, true);
  if (!result.handedOff) {
    return;
  }
  assert.deepEqual(result.handoff.manifest.cells, []);
  assert.equal(result.handoff.manifest.seriesStatus, "no-plan");
  assert.equal(acceptHandoffPackage(result.handoff.bytesRead).accepted, true);
  assert.equal(traceHandoff(archive, result.handoff.bytesRead).verified, true);
});

test("tracing against changed or substituted originals is refused", () => {
  const bytes = encodeVolume(91, 1, [plan(), grant(), samples([0, 3, 5, 10])]);
  const archive = collect([bytes]);
  const result = handoffWindow(archive, window, 4096);
  assert.equal(result.handedOff, true);
  if (!result.handedOff) {
    return;
  }
  const substituted = collect([encodeVolume(99, 1, [plan(), grant(), samples([0, 3, 5, 10])])]);
  assert.deepEqual(traceHandoff(substituted, result.handoff.bytesRead).pages.map(page => page.status),
    ["missing-volume", "missing-volume", "missing-volume"]);
  assert.equal(traceHandoff(collect([]), result.handoff.bytesRead).verified, false);
});

test("the CLI writes, accepts and traces a handoff package", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { cli } = await import("../src/archive-cli.js");
  const sandbox = await mkdtemp(join(tmpdir(), "rain-handoff-"));
  try {
    const volume = join(sandbox, "a.rawd");
    const output = join(sandbox, "handoff.bin");
    await writeFile(volume, encodeVolume(95, 1, [plan(), grant(), samples([0, 3, 5, 10])]));
    const issued = await cli(["handoff", "17", "120", "160", "4096", output, volume]) as {
      handedOff: boolean; bytes: number; cells: number;
    };
    assert.equal(issued.handedOff, true);
    assert.equal((await readFile(output)).length, issued.bytes);
    assert.deepEqual(await cli(["accept", "4096", output]), {
      accepted: true, bytes: issued.bytes, window,
      files: 1, cells: 4, placeholders: 0,
    });
    assert.equal((await cli(["trace-handoff", output, "4096", volume]) as { verified: boolean }).verified, true);
    assert.equal((await cli(["accept", String(issued.bytes - 1), output]) as { reason: string }).reason, "over-limit");
    await assert.rejects(cli(["handoff", "17", "120", "160", "4096", output, volume]), { code: "EEXIST" });
    const refused = await cli(["handoff", "17", "120", "160", "1", join(sandbox, "small.bin"), volume]) as {
      handedOff: boolean;
    };
    assert.equal(refused.handedOff, false);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
