import { collect, pagesOf, type Archive } from "../observations/intake.js";
import { readSeries } from "../observations/effective.js";
import { assertWindow, type Window } from "../observations/authority.js";
import { encodeVolume, type Volume } from "../wire/volume.js";
import type { RainRecord, Version } from "../wire/records.js";

export type ExportBlock = {
  sequence: number;
  reason: "unrepresentable-correction" | "original-page-invalid";
};

export function convertVolume(original: Volume, version: Version):
  | { ok: true; buffer: Buffer; records: number }
  | { ok: false; blocked: ExportBlock[] } {
  const blocked: ExportBlock[] = original.rejected.map(page => ({
    sequence: page.sequence,
    reason: "original-page-invalid",
  }));
  const records: RainRecord[] = [];
  for (const page of original.pages) {
    if (page.record.kind === "correction" && version === 1) {
      blocked.push({ sequence: page.ref.sequence, reason: "unrepresentable-correction" });
    }
    records.push(page.record);
  }
  if (blocked.length) {
    blocked.sort((a, b) => a.sequence - b.sequence);
    return { ok: false, blocked };
  }
  return { ok: true, buffer: encodeVolume(original.volume, version, records), records: records.length };
}

export interface PackageResult {
  window: Window;
  version: Version;
  files: Buffer[];
  originalVolumeIds: number[];
  bytes: number;
}

function relevantVolumes(archive: Archive, window: Window): number[] {
  const relevant = new Set<number>();
  const add = (id: number) => relevant.add(id);
  for (const { ref, record } of pagesOf(archive, window.station, "plan")) {
    if (record.start <= window.start && record.end >= window.end) {
      add(ref.volume);
    }
  }
  for (const { ref, record } of pagesOf(archive, window.station, "grant")) {
    if (record.start < window.end && record.end > window.start) {
      add(ref.volume);
    }
  }
  for (const { ref, record } of pagesOf(archive, window.station, "samples")) {
    const end = record.start + record.interval * record.readings.length;
    if (record.start < window.end && end > window.start) {
      add(ref.volume);
    }
  }
  for (const { ref, record } of pagesOf(archive, window.station, "correction")) {
    if (record.tick >= window.start && record.tick < window.end) {
      add(ref.volume);
    }
  }
  return Array.from(relevant).sort((a, b) => a - b);
}

function compareEffective(archive: Archive, restored: Archive, window: Window): boolean {
  const before = readSeries(archive, window);
  const after = readSeries(restored, window);
  if (before.status !== "available" || after.status !== "available") {
    return before.status === after.status;
  }
  if (before.revision !== after.revision || before.band !== after.band || before.interval !== after.interval
      || before.cells.length !== after.cells.length) {
    return false;
  }
  return before.cells.every((cell, index) => {
    const other = after.cells[index];
    return cell.tick === other.tick && cell.status === other.status
      && cell.reading === other.reading && cell.device === other.device;
  });
}

export function transferWindow(archive: Archive, window: Window, version: Version, budget: number):
  | { packaged: true; result: PackageResult }
  | { packaged: false; reason: "no-sources" | "cannot-convert" | "limit" | "cannot-replay"; volume?: number } {
  assertWindow(window);
  if (!Number.isSafeInteger(budget) || budget < 1) {
    throw new RangeError("invalid transfer byte budget");
  }
  const ids = relevantVolumes(archive, window);
  if (!ids.length) {
    return { packaged: false, reason: "no-sources" };
  }
  const files: Buffer[] = [];
  let bytes = 0;
  for (const id of ids) {
    const original = archive.originals.get(id)!;
    const converted = convertVolume(original, version);
    if (!converted.ok) {
      return { packaged: false, reason: "cannot-convert", volume: id };
    }
    bytes += converted.buffer.length;
    if (bytes > budget) {
      return { packaged: false, reason: "limit" };
    }
    files.push(converted.buffer);
  }
  if (!compareEffective(archive, collect(files), window)) {
    return { packaged: false, reason: "cannot-replay" };
  }
  return { packaged: true, result: { window, version, files, originalVolumeIds: ids, bytes } };
}
