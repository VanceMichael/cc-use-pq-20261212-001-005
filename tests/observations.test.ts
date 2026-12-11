import assert from "node:assert/strict";
import test from "node:test";
import { choosePlan, describeHandoffs } from "../src/observations/authority.js";
import { checkCoverage, compareCoverage } from "../src/observations/coverage.js";
import { readSeries } from "../src/observations/effective.js";
import { collect } from "../src/observations/intake.js";
import { compareStations } from "../src/observations/stations.js";
import { encodeVolume } from "../src/wire/volume.js";
import { complete, correction, grant, plan, samples, window } from "./fixtures.js";

test("coverage splits runs at missing and absent samples while preserving zero", () => {
  const a = encodeVolume(1, 1, [grant(), plan(), samples([0, null, 13])]);
  const archive = collect([a]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells.map(cell => cell.status), ["measured", "explicit-missing", "measured", "no-sample"]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "partial");
  assert.equal(report.total, null);
  assert.equal(report.bandReached, null);
  assert.equal(report.measuredCells, 2);
  assert.deepEqual(report.intervals.map(item => [item.start, item.end, item.amount]), [[120, 130, 0], [140, 150, 13]]);
  assert.deepEqual(report.gaps.map(item => [item.start, item.end, item.reason]),
    [[130, 140, "explicit-missing"], [150, 160, "no-sample"]]);
});

test("the highest covering plan wins, and an off-grid request does not silently use an older plan", () => {
  const a = encodeVolume(1, 1, [plan({ revision: 1, interval: 5 }), plan()]);
  const collection = collect([a]);
  assert.equal(choosePlan(collection, { ...window, start: 125 }).status, "off-grid");
  const selected = choosePlan(collection, window);
  assert.equal(selected.status, "available");
  assert.equal(selected.plan.plan.interval, 10);
  assert.equal(selected.plan.plan.revision, 2);
  assert.deepEqual(selected.plan.evidence.map(ref => ref.sequence), [2]);
  assert.equal(choosePlan(collection, { ...window, end: 165 }).status, "no-plan");
});

test("same plan revision with differing band prevents release independent of file order", () => {
  const a = encodeVolume(1, 1, [plan(), grant(), samples()]);
  const b = encodeVolume(2, 1, [plan({ band: 24 })]);
  for (const collected of [collect([a, b]), collect([b, a])]) {
    const coverage = checkCoverage(collected, window);
    assert.equal(coverage.status, "plan-conflict");
    assert.deepEqual(coverage.evidence.map(ref => ref.volume), [1, 2]);
  }
});

test("exclusive handoff uses new device at the exact boundary", () => {
  const bytes = encodeVolume(1, 2, [
    plan(), grant({ end: 140 }), grant({ device: 42, grant: 5, start: 140 }),
    samples([8, 7, 89, 89]),
    samples([78, 78, 4, 6], { device: 42, grant: 5 }),
  ]);
  const archive = collect([bytes]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "complete");
  assert.equal(report.total, 25);
  assert.equal(report.bandReached, true);
  assert.deepEqual(report.intervals[0].devices, [21, 42]);
  assert.equal(report.intervals[0].firstPeakAt, 120);
  assert.deepEqual(describeHandoffs(archive, window), [
    { start: 120, end: 140, authority: "authorised", devices: [21] },
    { start: 140, end: 160, authority: "authorised", devices: [42] },
  ]);
});

test("overlapping authority invalidates even equal measurements in the overlap", () => {
  const bytes = encodeVolume(1, 1, [
    plan(), grant({ end: 150 }), grant({ device: 22, grant: 2, start: 130 }),
    samples([1, 7, 7, 1]),
    samples([1, 7, 7, 1], { device: 22, grant: 2 }),
  ]);
  const archive = collect([bytes]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "partial");
  assert.deepEqual(report.gaps, [{ start: 130, end: 150, count: 2, reason: "handoff-conflict" }]);
  assert.deepEqual(report.intervals.map(i => [i.start, i.end, i.devices]), [[120, 130, [21]], [150, 160, [22]]]);
  assert.equal(describeHandoffs(archive, window)[1].authority, "handoff-conflict");
});

test("unchanged copies of a grant are allowed and retain their own provenance", () => {
  const two = encodeVolume(200, 1, [grant()]);
  const archive = collect([two, complete()]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells[0].sources.map(ref => [ref.volume, ref.sequence]), [[100, 2], [200, 1], [100, 3]]);
  assert.equal(series.cells[0].reading, 0);
  assert.equal(series.cells[1].reading, 3);
});

test("amendment order follows approval rather than arrival, with duplicate evidence retained", () => {
  const amended = encodeVolume(2, 2, [
    correction({ approval: 7, before: null, after: 9 }),
    correction({ approval: 5, before: 3, after: null }),
    correction({ approval: 5, before: 3, after: null }),
  ]);
  const archive = collect([amended, complete()]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.equal(series.cells[1].reading, 9);
  assert.deepEqual(series.cells[1].amendments.map(ref => ref.sequence), [2, 3, 1]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "complete");
  assert.equal(report.total, 24);
  assert.equal(report.bandReached, false);
});

test("conflicting approvals are visible and cannot be promoted by a later amendment", () => {
  const amend = encodeVolume(2, 2, [
    correction({ after: 14 }),
    correction({ after: 15 }),
    correction({ approval: 3, before: 3, after: 99 }),
  ]);
  const archive = collect([complete(), amend]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  const cell = series.cells[1];
  assert.equal(cell.status, "correction-conflict");
  assert.deepEqual(cell.amendments.map(ref => ref.sequence), [1, 2]);
  assert.equal(cell.reading, null);
  assert.equal(series.cells[2].reading, 5);
});

test("remarks from unauthorised owner cannot fill a gap or change a reading", () => {
  const unapproved = encodeVolume(14, 2, [
    correction({ device: 22, grant: 5, before: null, after: 17, tick: 150 }),
    correction({ grant: 4, before: 0, after: 17, tick: 120 }),
    samples([5, 15, 5, 5], { grant: 4 }),
  ]);
  const original = encodeVolume(1, 1, [plan(), grant(), samples([0, 3, 5])]);
  const series = readSeries(collect([original, unapproved]), window);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells.map(cell => [cell.status, cell.reading, cell.amendments.length]), [
    ["measured", 0, 0], ["measured", 3, 0], ["measured", 5, 0], ["no-sample", null, 0],
  ]);
});

test("a reading conflict stays visible even when an amendment matches one proposed value", () => {
  const conflicting = encodeVolume(2, 2, [samples([1, 3, 5, 10]), correction({ tick: 120, before: 0, after: 1 })]);
  const result = readSeries(collect([complete(), conflicting]), window);
  assert.equal(result.status, "available");
  assert.equal(result.cells[0].status, "reading-conflict");
  assert.equal(result.cells[0].sources.length, 3);
  assert.equal(result.cells[0].amendments.length, 0);
});

test("coverage comparison requires complete results for both same-grid archives", () => {
  const baseline = collect([complete()]);
  const replacement = collect([encodeVolume(200, 1, [plan(), grant(), samples([2, 2, 5, 10])])]);
  const incomplete = collect([encodeVolume(201, 1, [plan(), grant(), samples([2, null, 5, 10])])]);
  assert.deepEqual(compareCoverage(baseline, replacement, window), {
    comparable: true, difference: 1, left: "complete", right: "complete",
    changes: [{ tick: 120, left: 0, right: 2, difference: 2 }, { tick: 130, left: 3, right: 2, difference: -1 }],
  });
  assert.deepEqual(compareCoverage(baseline, incomplete, window), {
    comparable: false, difference: null, left: "complete", right: "partial", changes: [],
  });
});

test("cross-station comparison preserves unmatched cell reasons at the shared tick", () => {
  const other = encodeVolume(200, 2, [
    plan({ station: 30 }), grant({ station: 30 }), samples([null, 3, 4, 9], { station: 30 }),
  ]);
  const archive = collect([other, complete()]);
  const result = compareStations(archive, window, { ...window, station: 30 });
  assert.equal(result.comparable, true);
  assert.deepEqual(result.unavailable, [{ tick: 120, left: "measured", right: "explicit-missing" }]);
  assert.deepEqual(result.readings.map(row => row.difference), [0, 1, 1]);
  assert.throws(() => compareStations(archive, window, window), /different stations/);
  assert.deepEqual(compareStations(archive, window, { ...window, station: 44 }),
    { comparable: false, reason: "missing-plan" });
});

test("window budgets cover large input with small archive metadata", () => {
  const long = { station: 17, start: 0, end: 1441 };
  const archive = collect([encodeVolume(100, 1, [plan({ start: 0, end: 1441, interval: 1 })])]);
  assert.throws(() => readSeries(archive, long), /window exceeds/);
  assert.throws(() => readSeries(archive, { ...long, end: 1.5 }), /invalid observation window/);
});

test("a misphased run contributes neither zeros nor measurements from nearby ticks", () => {
  const mixed = encodeVolume(7, 1, [
    plan(), grant(), samples([6, 9], { start: 125 }), samples([22, 44, 88], { interval: 5 }),
    samples([0, 3], { start: 140 }),
  ]);
  const archive = collect([mixed]);
  const result = readSeries(archive, window);
  assert.equal(result.status, "available");
  assert.deepEqual(result.cells.map(cell => cell.reading), [null, null, 0, 3]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "partial");
  assert.deepEqual(report.gaps, [{ start: 120, end: 140, count: 2, reason: "no-sample" }]);
  assert.equal(report.intervals[0].amount, 3);
});

test("handoff gaps remain distinct from intervals with authorised but absent devices", () => {
  const partial = encodeVolume(14, 1, [
    plan(), grant({ start: 120, end: 130 }), grant({ device: 49, grant: 2, start: 150 }),
    samples([0]),
  ]);
  const archive = collect([partial]);
  assert.deepEqual(describeHandoffs(archive, window), [
    { start: 120, end: 130, authority: "authorised", devices: [21] },
    { start: 130, end: 150, authority: "no-device", devices: [] },
    { start: 150, end: 160, authority: "authorised", devices: [49] },
  ]);
  const coverage = checkCoverage(archive, window);
  assert.equal(coverage.status, "partial");
  assert.deepEqual(coverage.gaps, [
    { start: 130, end: 150, count: 2, reason: "no-device" },
    { start: 150, end: 160, count: 1, reason: "no-sample" },
  ]);
});

test("different plan grids refuse to compare apparently complete stations", () => {
  const wide = encodeVolume(41, 2, [
    plan({ station: 35, interval: 20 }), grant({ station: 35 }), samples([10, 5], { station: 35, interval: 20 }),
  ]);
  const archive = collect([complete(), wide]);
  const other = { ...window, station: 35 };
  assert.equal(checkCoverage(archive, other).status, "complete");
  assert.equal(checkCoverage(archive, window).status, "complete");
  assert.deepEqual(compareStations(archive, window, other), { comparable: false, reason: "different-grid" });
});
