import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CODEC_LIMITS, decodeRecord, encodeRecord, type RainRecord, type Version } from "../src/wire/records.js";
import { decodeVolume, encodeVolume, VOLUME_LIMITS } from "../src/wire/volume.js";
import { collect, pagesOf, stationNumbers } from "../src/observations/intake.js";
import { plan, grant, samples, correction, complete } from "./fixtures.js";

const FIRST = 16;
const SECOND = FIRST + VOLUME_LIMITS.directoryEntry;

test("device encodings preserve declared time and zero versus explicit missing", () => {
  const readings = [0, null, 50_000, 255, 256];
  const series = samples(readings, { station: 300, device: 924, grant: 256, start: 50_000, interval: 17 });
  const little = encodeRecord(series, 1);
  const big = encodeRecord(series, 2);
  assert.equal(little.readUInt16LE(0), 300);
  assert.equal(big.readUInt16BE(2), 924);
  assert.equal(little.readUInt32LE(6), 50_000);
  assert.equal(big.readUInt32BE(6), 50_000);
  assert.deepEqual(decodeRecord(3, little, 1), series);
  assert.deepEqual(decodeRecord(3, big, 2), series);
  assert.equal(little.readUInt16LE(13), 0);
  assert.equal(big.readUInt16BE(15), 65_535);
});

test("reject nonsensical grids and samples outside the supported tick range", () => {
  assert.throws(() => encodeRecord(plan({ end: 157 }), 1), /boundaries/);
  assert.throws(() => encodeRecord(plan({ interval: 0 }), 1), /interval/);
  assert.throws(() => encodeRecord(plan({ station: 0 }), 2), /station/);
  assert.throws(() => encodeRecord(plan({ band: 50_001 }), 2), /band/);
  assert.throws(() => encodeRecord(grant({ end: 120 }), 2), /empty/);
  assert.throws(() => encodeRecord(grant({ grant: 0 }), 2), /revision/);
  assert.throws(() => encodeRecord(samples([], {}), 1), /sample count/);
  assert.throws(() => encodeRecord(samples([-1]), 1), /rain amount/);
  assert.throws(() => encodeRecord(samples([60_000]), 2), /rain amount/);
  const late = samples([1, 2], { start: CODEC_LIMITS.tick - 5, interval: 10 });
  assert.throws(() => encodeRecord(late, 1), /tick/);
});

test("a correction can set or restore an explicit gap only in version two", () => {
  const remove = correction({ before: 3, after: null });
  const restore = correction({ before: null, after: 3, approval: 3 });
  const packageBytes = encodeVolume(300, 2, [remove, restore]);
  const volume = decodeVolume(packageBytes);
  assert.equal(volume.version, 2);
  assert.deepEqual(volume.pages.map(page => page.record), [remove, restore]);
  assert.deepEqual(volume.rejected, []);
  assert.throws(() => encodeVolume(301, 1, [remove]), /cannot contain corrections/);
});

test("truncated directory aborts opening while a truncated final payload preserves preceding pages", () => {
  const source = complete();
  assert.throws(() => decodeVolume(source.subarray(0, FIRST + 2)), /directory size/);
  const report = decodeVolume(source.subarray(0, source.length - 5));
  assert.equal(report.volume, 100);
  assert.deepEqual(report.pages.map(page => page.record.kind), ["plan", "grant"]);
  assert.equal(report.rejected[0].sequence, 3);
  assert.equal(report.rejected[0].reason, "invalid-locator");
});

test("out of range locators do not consume good pages or allocate declared lengths", () => {
  const bytes = complete();
  bytes.writeUInt32BE(0xffffffff, SECOND + 8);
  const damaged = decodeVolume(bytes);
  assert.equal(damaged.pages.length, 2);
  assert.equal(damaged.pages[1].record.kind, "samples");
  assert.deepEqual(damaged.rejected.map(entry => [entry.sequence, entry.reason]), [[2, "invalid-locator"]]);
  bytes.writeUInt32BE(0, SECOND + 8);
  bytes.writeUInt32BE(0xffffffff, SECOND + 4);
  const changed = decodeVolume(bytes);
  assert.deepEqual(changed.rejected.map(row => row.reason), ["invalid-locator"]);
  assert.deepEqual(changed.pages.map(row => row.ref.sequence), [1, 3]);
});

test("overlapping locators do not make the nonoverlapping third record unavailable", () => {
  const original = complete();
  const offset = original.readUInt32BE(FIRST + 4);
  original.writeUInt32BE(offset + 1, SECOND + 4);
  original.writeUInt32BE(13, SECOND + 8);
  const observed = decodeVolume(original);
  assert.equal(observed.pages.length, 1);
  assert.equal(observed.pages[0].record.kind, "samples");
  assert.deepEqual(observed.rejected.map(row => row.reason), ["overlap", "overlap"]);
});

test("an invalid duplicate locator still makes the other occurrence ambiguous", () => {
  const bytes = complete();
  bytes.writeUInt16BE(1, SECOND);
  bytes.writeUInt32BE(7, SECOND + 4);
  const volume = decodeVolume(bytes);
  assert.deepEqual(volume.pages.map(page => page.ref.sequence), [3]);
  assert.deepEqual(volume.rejected.map(page => [page.sequence, page.reason]), [
    [1, "invalid-locator"], [1, "sequence-conflict"],
  ]);
});

test("page with matching bytes but unexpected type is handled independently", () => {
  const original = complete();
  original.writeUInt8(64, FIRST + 2);
  const scanned = decodeVolume(original);
  assert.deepEqual(scanned.rejected.map(row => [row.sequence, row.reason]), [[1, "bad-record"]]);
  assert.deepEqual(scanned.pages.map(row => row.record.kind), ["grant", "samples"]);
  assert.equal(scanned.digest, createHash("sha256").update(original).digest("hex"));
  assert.match(scanned.pages[0].ref.hash, /^[a-f0-9]{64}$/);
});

test("a valid digest cannot substitute for semantic validation of inner values", () => {
  const bytes = complete();
  const offset = bytes.readUInt32BE(FIRST + 4);
  const raw = bytes.subarray(offset, offset + bytes.readUInt32BE(FIRST + 8));
  raw.writeUInt8(0, 12);
  createHash("sha256").update(raw).digest().copy(bytes, FIRST + 12, 0, VOLUME_LIMITS.hashBytes);
  const volume = decodeVolume(bytes);
  assert.equal(volume.rejected.length, 1);
  assert.equal(volume.rejected[0].reason, "bad-record");
  assert.equal(volume.pages[0].record.kind, "grant");
});

test("unreadable inputs and conflicting originals do not hide independent stations", () => {
  const first = complete();
  const conflict = encodeVolume(100, 1, [plan({ revision: 5 }), grant(), samples()]);
  const other = encodeVolume(200, 1, [plan({ station: 32 }), grant({ station: 32 })]);
  const archive = collect([first, Buffer.from("xxxx"), other, other, conflict]);
  assert.deepEqual(stationNumbers(archive), [32]);
  assert.deepEqual(Array.from(archive.originals.keys()), [200]);
  assert.equal(archive.duplicates.get(200), 1);
  assert.equal(pagesOf(archive, 17, "samples").length, 0);
  assert.deepEqual(archive.problems.map(item => [item.input, item.reason]), [
    [0, "conflicting-original"], [1, "unreadable"], [4, "conflicting-original"],
  ]);
});

test("content and volume limits are enforced before iterating the entire archive", () => {
  assert.throws(() => collect(Array(33).fill(complete())), /too many/);
  const large = Buffer.alloc(8 * 1024 * 1024);
  assert.throws(() => collect([large, large, large, large]), /input budget/);
  const hugeRun = samples(Array(720).fill(0));
  assert.throws(() => collect([encodeVolume(120, 1, Array(167).fill(hugeRun))]), /sample budget/);
  assert.throws(() => encodeVolume(0, 1, [plan()]), /volume ID/);
  assert.throws(() => encodeVolume(1, 3 as Version, [plan()]), /version/);
});

test("every prefix of a well formed mixed version page remains bounded", () => {
  const records: RainRecord[] = [
    plan(), grant(),
    samples([7, null, 0, 50_000]),
    correction({ tick: 130, before: null, after: 4 }),
  ];
  const bytes = encodeVolume(500, 2, records);
  const payloadStart = bytes.readUInt32BE(12) + 16;
  for (let n = 0; n < payloadStart; n++) {
    assert.throws(() => decodeVolume(bytes.subarray(0, n)), RangeError);
  }
  for (let n = payloadStart; n <= bytes.length; n++) {
    const volume = decodeVolume(bytes.subarray(0, n));
    assert.equal(volume.pages.length + volume.rejected.length, records.length);
    for (const page of volume.pages) {
      assert.ok(page.offset + page.length <= n);
      assert.deepEqual(page.record, records[page.ref.sequence - 1]);
    }
  }
});
