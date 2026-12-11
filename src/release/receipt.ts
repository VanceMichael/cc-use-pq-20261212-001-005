import { createHash } from "node:crypto";
import { assertWindow, type Window } from "../observations/authority.js";
import { summariseSeries, type CoverageInterval, type CoverageReport } from "../observations/coverage.js";
import { readSeries, type Series } from "../observations/effective.js";
import { type Archive } from "../observations/intake.js";
import type { PageRef } from "../wire/volume.js";

interface VolumeProof {
  volume: number;
  digest: string;
}

export interface ReceiptBody {
  schema: 1;
  window: Window;
  revision: number;
  interval: number;
  total: number;
  band: number;
  bandReached: boolean;
  summary: CoverageInterval;
  volumes: VolumeProof[];
  evidence: PageRef[];
}

export interface Receipt extends ReceiptBody {
  checksum: string;
}

export type ReleaseResult =
  | { published: true; receipt: Receipt }
  | { published: false; coverage: CoverageReport };

const hex = /^[0-9a-f]{64}$/;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(stableJson).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
  }
  const serialised = JSON.stringify(value);
  if (serialised === undefined) {
    throw new TypeError("receipt contains a non-JSON field");
  }
  return serialised;
}

function digest(body: ReceiptBody): string {
  return createHash("sha256").update(stableJson(body)).digest("hex");
}

function pageKey(reference: PageRef): string {
  return reference.volume + ":" + reference.sequence;
}

function evidenceFor(series: Extract<Series, { status: "available" }>): PageRef[] {
  const refs = new Map<string, PageRef>();
  for (const ref of series.planSources) {
    refs.set(pageKey(ref), ref);
  }
  for (const cell of series.cells) {
    for (const ref of [...cell.sources, ...cell.amendments]) {
      refs.set(pageKey(ref), ref);
    }
  }
  return Array.from(refs.values()).sort((a, b) => a.volume - b.volume || a.sequence - b.sequence);
}

export function releaseWindow(archive: Archive, window: Window): ReleaseResult {
  const series = readSeries(archive, window);
  const coverage = summariseSeries(series);
  if (coverage.status !== "complete" || series.status !== "available") {
    return { published: false, coverage };
  }
  const volumes = Array.from(archive.originals.values())
    .map(({ volume, digest: sourceDigest }) => ({ volume, digest: sourceDigest }))
    .sort((a, b) => a.volume - b.volume);
  const body: ReceiptBody = {
    schema: 1,
    window,
    revision: series.revision,
    interval: series.interval,
    total: coverage.total!,
    band: coverage.band,
    bandReached: coverage.bandReached!,
    summary: coverage.intervals[0],
    volumes,
    evidence: evidenceFor(series),
  };
  return { published: true, receipt: { ...body, checksum: digest(body) } };
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("receipt object expected");
  }
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, names: string[]): void {
  const expected = new Set(names);
  if (Object.keys(value).length !== names.length || Object.keys(value).some(key => !expected.has(key))) {
    throw new TypeError("receipt has unexpected fields");
  }
}

function positive(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new RangeError("invalid receipt " + label);
  }
  return value;
}

function unsigned(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  return value === 0 ? 0 : positive(value, label, max);
}

function digestField(value: unknown): string {
  if (typeof value !== "string" || !hex.test(value)) {
    throw new TypeError("invalid receipt hash");
  }
  return value;
}

function readWindow(value: unknown): Window {
  const row = object(value);
  exactFields(row, ["station", "start", "end"]);
  const window = {
    station: positive(row.station, "station", 0xffff),
    start: unsigned(row.start, "start"),
    end: positive(row.end, "end"),
  };
  assertWindow(window);
  return window;
}

function readSummary(value: unknown): CoverageInterval {
  const row = object(value);
  exactFields(row, ["start", "end", "count", "amount", "peak", "firstPeakAt", "devices"]);
  if (!Array.isArray(row.devices) || row.devices.length > 1440) {
    throw new TypeError("invalid receipt devices");
  }
  return {
    start: unsigned(row.start, "start"),
    end: positive(row.end, "end"),
    count: positive(row.count, "count", 1440),
    amount: unsigned(row.amount, "amount"),
    peak: unsigned(row.peak, "peak", 50_000),
    firstPeakAt: unsigned(row.firstPeakAt, "peak tick"),
    devices: row.devices.map(id => positive(id, "device", 0xffff)),
  };
}

function readVolumes(values: unknown): VolumeProof[] {
  if (!Array.isArray(values) || values.length > 32 || values.length === 0) {
    throw new TypeError("invalid receipt volume list");
  }
  let previous = 0;
  return values.map(value => {
    const row = object(value);
    exactFields(row, ["volume", "digest"]);
    const volume = positive(row.volume, "volume", 0xffffffff);
    if (volume <= previous) {
      throw new RangeError("receipt volumes must be unique and ordered");
    }
    previous = volume;
    return { volume, digest: digestField(row.digest) };
  });
}

function readEvidence(values: unknown, originals: Set<number>): PageRef[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > 131_072) {
    throw new TypeError("invalid receipt evidence list");
  }
  let previousVolume = 0;
  let previousSequence = 0;
  return values.map(value => {
    const entry = object(value);
    exactFields(entry, ["volume", "sequence", "hash"]);
    const volume = positive(entry.volume, "page volume", 0xffffffff);
    const sequence = positive(entry.sequence, "page sequence", 0xffff);
    if (!originals.has(volume) || volume < previousVolume
        || (volume === previousVolume && sequence <= previousSequence)) {
      throw new RangeError("receipt page order or ownership does not match volume list");
    }
    previousVolume = volume;
    previousSequence = sequence;
    return { volume, sequence, hash: digestField(entry.hash) };
  });
}

export function parseReceipt(candidate: unknown): Receipt {
  const row = object(candidate);
  exactFields(row, ["schema", "window", "revision", "interval", "total", "band", "bandReached",
    "summary", "volumes", "evidence", "checksum"]);
  if (row.schema !== 1 || typeof row.bandReached !== "boolean") {
    throw new TypeError("unsupported receipt");
  }
  const volumes = readVolumes(row.volumes);
  const receipt: Receipt = {
    schema: 1,
    window: readWindow(row.window),
    revision: positive(row.revision, "revision", 0xffff),
    interval: positive(row.interval, "interval", 60),
    total: unsigned(row.total, "total"),
    band: positive(row.band, "band", 50_000),
    bandReached: row.bandReached,
    summary: readSummary(row.summary),
    volumes,
    evidence: readEvidence(row.evidence, new Set(volumes.map(volume => volume.volume))),
    checksum: digestField(row.checksum),
  };
  const { checksum, ...body } = receipt;
  if (digest(body) !== checksum) {
    throw new TypeError("receipt checksum does not match");
  }
  return receipt;
}

export type ReceiptVerification =
  | { verified: true }
  | { verified: false; reason: "receipt-format" | "originals-changed" | "cannot-replay" | "decision-changed" };

export function verifyReceipt(archive: Archive, candidate: unknown): ReceiptVerification {
  let receipt: Receipt;
  try {
    receipt = parseReceipt(candidate);
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof RangeError)) {
      throw error;
    }
    return { verified: false, reason: "receipt-format" };
  }
  if (archive.originals.size !== receipt.volumes.length || receipt.volumes.some(volume =>
    archive.originals.get(volume.volume)?.digest !== volume.digest)) {
    return { verified: false, reason: "originals-changed" };
  }
  const replay = releaseWindow(archive, receipt.window);
  if (!replay.published) {
    return { verified: false, reason: "cannot-replay" };
  }
  if (replay.receipt.checksum !== receipt.checksum) {
    return { verified: false, reason: "decision-changed" };
  }
  return { verified: true };
}
