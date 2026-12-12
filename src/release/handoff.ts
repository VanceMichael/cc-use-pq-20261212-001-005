import { describeHandoffs, type DeviceInterval, type Window } from "../observations/authority.js";
import { summariseSeries, type AvailableCoverage, type CoverageReport } from "../observations/coverage.js";
import { readSeries, type CellStatus, type Series } from "../observations/effective.js";
import { collect, type Archive } from "../observations/intake.js";
import type { RainRecord, Version } from "../wire/records.js";
import { encodeVolumePages, type Page, type PageRef, type RejectedPage } from "../wire/volume.js";
import { bodyDigest, bufferDigest } from "./canonical.js";

/**
 * Range-scoped offline handoff.
 *
 * A handoff carries only the pages that can affect the requested window, so a
 * damaged page elsewhere in a volume no longer blocks delivery. Damaged pages
 * inside the covered slice are not converted into zero readings: the package
 * declares them as placeholders naming the original byte range and page
 * sequence, which keeps those cells visibly missing for the receiver and
 * lets a holder of the original volumes check the claim.
 */

const PACKAGE_FORMAT = 1;
const PAGE_REASONS = [
  "invalid-locator", "sequence-conflict", "overlap", "checksum", "bad-record",
] as const;

export type PlaceholderReason = (typeof PAGE_REASONS)[number];

export interface HandoffCell {
  tick: number;
  status: CellStatus;
  device: number | null;
  reading: number | null;
  sources: PageRef[];
  amendments: PageRef[];
}

export interface HandoffPage {
  original: PageRef;
  byteStart: number;
  byteEnd: number;
  kind: RainRecord["kind"];
}

export interface HandoffPlaceholder {
  volume: number;
  sequence: number;
  reason: PlaceholderReason;
  kind: number;
  byteStart: number;
  byteEnd: number | null;
}

export interface HandoffFile {
  volume: number;
  version: Version;
  originalDigest: string;
  digest: string;
  bytes: number;
  pages: number;
}

export interface HandoffManifestBody {
  schema: 1;
  kind: "range-handoff";
  window: Window;
  seriesStatus: Series["status"];
  revision: number | null;
  interval: number | null;
  band: number | null;
  planSources: PageRef[];
  cells: HandoffCell[];
  handoffs: DeviceInterval[];
  coverage: CoverageReport;
  evidence: PageRef[];
  files: HandoffFile[];
  pages: HandoffPage[];
  placeholders: HandoffPlaceholder[];
}

export interface HandoffManifest extends HandoffManifestBody {
  checksum: string;
}

export interface HandoffPackage {
  manifest: HandoffManifest;
  payloads: Buffer[];
  /** The complete package file, manifest included. */
  bytesRead: Buffer;
  bytes: number;
}

export type HandoffResult =
  | { handedOff: true; handoff: HandoffPackage }
  | { handedOff: false; reason: "no-sources" | "cannot-convert" | "limit" | "cannot-replay"; volume?: number };

function overlaps(page: Page, window: Window): boolean {
  const { record } = page;
  if (record.kind === "plan") {
    return record.start <= window.start && record.end >= window.end;
  }
  if (record.kind === "grant") {
    return record.start < window.end && record.end > window.start;
  }
  if (record.kind === "samples") {
    const last = record.start + record.interval * (record.readings.length - 1);
    return record.start < window.end && last >= window.start;
  }
  return record.tick >= window.start && record.tick < window.end;
}

/**
 * Deliver a page only when it can still change the requested window: the
 * highest covering plans, every grant that holds authority at some tick,
 * sample runs the selected grid can actually read, and corrections at the
 * window's ticks. Unrelated stations, off-grid runs and distant records stay
 * behind even when they share a volume.
 */
function isRelevant(page: Page, window: Window, series: Series): boolean {
  const { record } = page;
  if (record.station !== window.station) {
    return false;
  }
  if (record.kind === "plan") {
    return record.start <= window.start && record.end >= window.end;
  }
  if (record.kind === "grant") {
    return record.start < window.end && record.end > window.start;
  }
  if (record.kind === "samples") {
    if (series.status !== "available") {
      return overlaps(page, window);
    }
    if (record.interval !== series.interval
        || (record.start - series.window.start) % series.interval !== 0) {
      return false;
    }
    return overlaps(page, window);
  }
  return record.tick >= window.start && record.tick < window.end;
}

function comparePage(a: Page, b: Page): number {
  return a.ref.volume - b.ref.volume || a.ref.sequence - b.ref.sequence;
}

function compareRefs(a: PageRef, b: PageRef): number {
  return a.volume - b.volume || a.sequence - b.sequence;
}

function collectCells(series: Series): HandoffCell[] {
  if (series.status !== "available") {
    return [];
  }
  return series.cells.map(cell => ({
    tick: cell.tick,
    status: cell.status,
    device: cell.device,
    reading: cell.reading,
    sources: cell.sources,
    amendments: cell.amendments,
  }));
}

function collectEvidence(series: Series, cells: HandoffCell[]): PageRef[] {
  const refs = new Map<string, PageRef>();
  const add = (ref: PageRef) => refs.set(ref.volume + ":" + ref.sequence, ref);
  for (const ref of series.planSources) {
    add(ref);
  }
  for (const cell of cells) {
    for (const ref of [...cell.sources, ...cell.amendments]) {
      add(ref);
    }
  }
  return Array.from(refs.values()).sort(compareRefs);
}

function projectSeries(series: Series): {
  seriesStatus: Series["status"];
  revision: number | null;
  interval: number | null;
  band: number | null;
  planSources: PageRef[];
} {
  if (series.status !== "available") {
    return {
      seriesStatus: series.status, revision: null, interval: null, band: null, planSources: series.planSources,
    };
  }
  return {
    seriesStatus: series.status,
    revision: series.revision,
    interval: series.interval,
    band: series.band,
    planSources: series.planSources,
  };
}

/**
 * A page that failed to decode has no trusted record, so its station and
 * coverage are unknown. It is declared as a placeholder whenever it sits in a
 * volume that contributes to the window, which keeps the affected cells
 * missing instead of letting a packaging step read them as zero.
 */
function placeholdersFor(id: number, rejected: readonly RejectedPage[]): HandoffPlaceholder[] {
  return rejected
    .map(page => ({
      volume: id,
      sequence: page.sequence,
      reason: page.reason,
      kind: page.type,
      byteStart: page.offset,
      byteEnd: page.length === null ? null : page.offset + page.length,
    }))
    .sort((a, b) => a.sequence - b.sequence || a.byteStart - b.byteStart);
}

export function encodeHandoffPackage(manifest: HandoffManifestBody, payloads: readonly Buffer[]): Buffer {
  const body: HandoffManifest = { ...manifest, checksum: bodyDigest(manifest) };
  const manifestBytes = Buffer.from(JSON.stringify(body), "utf8");
  const total = 10 + manifestBytes.length + payloads.reduce((sum, payload) => sum + payload.length, 0);
  const output = Buffer.alloc(total);
  output.write("RHOP", 0, 4, "ascii");
  output.writeUInt8(PACKAGE_FORMAT, 4);
  output.writeUInt8(0, 5);
  output.writeUInt32BE(manifestBytes.length, 6);
  manifestBytes.copy(output, 10);
  let at = 10 + manifestBytes.length;
  for (const payload of payloads) {
    payload.copy(output, at);
    at += payload.length;
  }
  return output;
}

export interface HandoffDecode {
  manifest: HandoffManifest;
  payloads: Buffer[];
}

export function decodeHandoffPackage(bytes: Buffer): HandoffDecode {
  if (!Buffer.isBuffer(bytes) || bytes.length < 10 || bytes.length > 32 * 1024 * 1024) {
    throw new RangeError("handoff package length outside bounds");
  }
  if (bytes.toString("ascii", 0, 4) !== "RHOP") {
    throw new RangeError("bad handoff package signature");
  }
  if (bytes.readUInt8(4) !== PACKAGE_FORMAT || bytes.readUInt8(5) !== 0) {
    throw new RangeError("unsupported handoff package format");
  }
  const manifestLength = bytes.readUInt32BE(6);
  const payloadStart = 10 + manifestLength;
  if (payloadStart > bytes.length) {
    throw new RangeError("handoff manifest exceeds package length");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(10, payloadStart)));
  } catch {
    throw new RangeError("handoff manifest is not valid JSON");
  }
  const manifest = readManifest(decoded);
  // Refuse manifests with unknown fields or a layout the encoder would never
  // have produced, so both parties agree on exactly what was signed.
  if (JSON.stringify(manifest) !== new TextDecoder("utf-8").decode(bytes.subarray(10, payloadStart))) {
    throw new RangeError("handoff manifest is not canonical");
  }
  const payloadBytes = bytes.length - payloadStart;
  if (manifest.files.reduce((sum, file) => sum + file.bytes, 0) !== payloadBytes) {
    throw new RangeError("handoff payload size does not match manifest");
  }
  const payloads: Buffer[] = [];
  let at = payloadStart;
  for (const file of manifest.files) {
    const payload = bytes.subarray(at, at + file.bytes);
    if (bufferDigest(payload) !== file.digest) {
      throw new RangeError("handoff payload digest does not match manifest");
    }
    payloads.push(payload);
    at += file.bytes;
  }
  return { manifest, payloads };
}

function expectKeys(row: Record<string, unknown>, names: readonly string[]): void {
  const expected = new Set(names);
  if (Object.keys(row).length !== names.length || Object.keys(row).some(key => !expected.has(key))) {
    throw new RangeError("handoff manifest has unexpected fields");
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RangeError("handoff manifest structure is invalid");
  }
  return value as Record<string, unknown>;
}

function natural(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER, zero = false): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)
      || value < 0 || value > max || (zero ? value < 0 : value <= 0)) {
    throw new RangeError("invalid handoff " + label);
  }
  return value;
}

function hashText(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new RangeError("invalid handoff hash");
  }
  return value;
}

function readRef(value: unknown): PageRef {
  const row = objectOf(value);
  expectKeys(row, ["volume", "sequence", "hash"]);
  return {
    volume: natural(row.volume, "page volume", 0xffffffff),
    sequence: natural(row.sequence, "page sequence", 0xffff),
    hash: hashText(row.hash),
  };
}

function readRefs(value: unknown): PageRef[] {
  if (!Array.isArray(value) || value.length > 131_072) {
    throw new RangeError("invalid handoff evidence list");
  }
  return value.map(readRef);
}

function readFiles(value: unknown): HandoffFile[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw new RangeError("invalid handoff file list");
  }
  let previous = 0;
  return value.map(item => {
    const row = objectOf(item);
    expectKeys(row, ["volume", "version", "originalDigest", "digest", "bytes", "pages"]);
    const file: HandoffFile = {
      volume: natural(row.volume, "volume", 0xffffffff),
      version: row.version as Version,
      originalDigest: hashText(row.originalDigest),
      digest: hashText(row.digest),
      bytes: natural(row.bytes, "file size"),
      pages: natural(row.pages, "page count", 131_072, true),
    };
    if (file.volume <= previous) {
      throw new RangeError("handoff volumes must be unique and ordered");
    }
    if (file.version !== 1 && file.version !== 2) {
      throw new RangeError("invalid handoff volume version");
    }
    previous = file.volume;
    return file;
  });
}

function readPages(value: unknown, fileVolumes: Set<number>): HandoffPage[] {
  if (!Array.isArray(value) || value.length > 131_072) {
    throw new RangeError("invalid handoff page list");
  }
  let previousVolume = 0;
  let previousSequence = 0;
  return value.map(item => {
    const row = objectOf(item);
    expectKeys(row, ["original", "byteStart", "byteEnd", "kind"]);
    const original = readRef(row.original);
    const kind = row.kind;
    if (typeof kind !== "string"
        || !["plan", "grant", "samples", "correction"].includes(kind)) {
      throw new RangeError("invalid handoff record kind");
    }
    const byteStart = natural(row.byteStart, "byte start", Number.MAX_SAFE_INTEGER, true);
    const byteEnd = natural(row.byteEnd, "byte end", Number.MAX_SAFE_INTEGER);
    if (byteEnd <= byteStart) {
      throw new RangeError("invalid handoff byte range");
    }
    if (!fileVolumes.has(original.volume)
        || original.volume < previousVolume
        || (original.volume === previousVolume && original.sequence <= previousSequence)) {
      throw new RangeError("handoff page order or ownership does not match file list");
    }
    previousVolume = original.volume;
    previousSequence = original.sequence;
    return { original, byteStart, byteEnd, kind: kind as RainRecord["kind"] };
  });
}

function readPlaceholders(value: unknown, fileVolumes: Set<number>): HandoffPlaceholder[] {
  if (!Array.isArray(value) || value.length > 131_072) {
    throw new RangeError("invalid handoff placeholder list");
  }
  return value.map(item => {
    const row = objectOf(item);
    expectKeys(row, ["volume", "sequence", "reason", "kind", "byteStart", "byteEnd"]);
    const volume = natural(row.volume, "placeholder volume", 0xffffffff);
    const reason = row.reason;
    const kind = natural(row.kind, "placeholder kind", 255, true);
    if (!fileVolumes.has(volume)) {
      throw new RangeError("placeholder volume is outside the file list");
    }
    if (typeof reason !== "string" || !(PAGE_REASONS as readonly string[]).includes(reason)) {
      throw new RangeError("invalid handoff placeholder reason");
    }
    const byteStart = natural(row.byteStart, "placeholder start", Number.MAX_SAFE_INTEGER, true);
    const byteEnd = row.byteEnd === null
      ? null
      : natural(row.byteEnd, "placeholder end", Number.MAX_SAFE_INTEGER);
    if (byteEnd !== null && byteEnd <= byteStart) {
      throw new RangeError("invalid handoff placeholder range");
    }
    return {
      volume, sequence: natural(row.sequence, "placeholder sequence", 0xffff),
      reason: reason as PlaceholderReason, kind, byteStart, byteEnd,
    };
  });
}

function readCells(value: unknown): HandoffCell[] {
  if (!Array.isArray(value) || value.length > 1440) {
    throw new RangeError("invalid handoff cell list");
  }
  let previousTick = -1;
  return value.map(item => {
    const row = objectOf(item);
    expectKeys(row, ["tick", "status", "device", "reading", "sources", "amendments"]);
    const tick = natural(row.tick, "cell tick", Number.MAX_SAFE_INTEGER, true);
    const status = row.status;
    if (tick < previousTick) {
      throw new RangeError("handoff cells must be ordered");
    }
    if (typeof status !== "string" || ![
      "measured", "explicit-missing", "no-sample", "reading-conflict", "correction-conflict",
      "no-device", "handoff-conflict",
    ].includes(status)) {
      throw new RangeError("invalid handoff cell status");
    }
    const reading = row.reading === null ? null : natural(row.reading, "cell reading", 50_000, true);
    previousTick = tick;
    return {
      tick,
      status: status as CellStatus,
      device: row.device === null ? null : natural(row.device, "cell device", 0xffff),
      reading,
      sources: readRefs(row.sources),
      amendments: readRefs(row.amendments),
    };
  });
}

function readHandoffs(value: unknown): DeviceInterval[] {
  if (!Array.isArray(value)) {
    throw new RangeError("invalid handoff authority list");
  }
  return value.map(item => {
    const row = objectOf(item);
    expectKeys(row, ["start", "end", "authority", "devices"]);
    const start = natural(row.start, "authority start", Number.MAX_SAFE_INTEGER, true);
    const end = natural(row.end, "authority end", Number.MAX_SAFE_INTEGER);
    const authority = row.authority;
    if (end <= start) {
      throw new RangeError("invalid handoff authority interval");
    }
    if (typeof authority !== "string"
        || !["authorised", "no-device", "handoff-conflict"].includes(authority)) {
      throw new RangeError("invalid handoff authority");
    }
    if (!Array.isArray(row.devices) || row.devices.length > 65_535) {
      throw new RangeError("invalid handoff authority devices");
    }
    return {
      start, end,
      authority: authority as DeviceInterval["authority"],
      devices: row.devices.map(device => natural(device, "authority device", 0xffff)),
    };
  });
}

function pageEvidence(manifest: HandoffManifest): PageRef[] {
  return manifest.evidence.map(ref => ({ ...ref })).sort(compareRefs);
}

function readManifest(candidate: unknown): HandoffManifest {
  const row = objectOf(candidate);
  expectKeys(row, ["schema", "kind", "window", "seriesStatus", "revision", "interval", "band",
    "planSources", "cells", "handoffs", "coverage", "evidence", "files", "pages", "placeholders", "checksum"]);
  if (row.schema !== 1 || row.kind !== "range-handoff") {
    throw new RangeError("unsupported handoff manifest");
  }
  const windowRow = objectOf(row.window);
  expectKeys(windowRow, ["station", "start", "end"]);
  const window: Window = {
    station: natural(windowRow.station, "station", 0xffff),
    start: natural(windowRow.start, "start", Number.MAX_SAFE_INTEGER, true),
    end: natural(windowRow.end, "end", Number.MAX_SAFE_INTEGER),
  };
  assertWindowSafety(window);
  const status = row.seriesStatus;
  if (typeof status !== "string"
      || !["available", "no-plan", "plan-conflict", "off-grid"].includes(status)) {
    throw new RangeError("invalid handoff series status");
  }
  const files = readFiles(row.files);
  const fileVolumes = new Set(files.map(file => file.volume));
  const pages = readPages(row.pages, fileVolumes);
  const placeholders = readPlaceholders(row.placeholders, fileVolumes);
  const manifest: HandoffManifest = {
    schema: 1,
    kind: "range-handoff",
    window,
    seriesStatus: status as Series["status"],
    revision: row.revision === null ? null : natural(row.revision, "revision", 0xffff),
    interval: row.interval === null ? null : natural(row.interval, "interval", 60),
    band: row.band === null ? null : natural(row.band, "band", 50_000),
    planSources: readRefs(row.planSources),
    cells: readCells(row.cells),
    handoffs: readHandoffs(row.handoffs),
    coverage: readCoverage(row.coverage),
    evidence: readRefs(row.evidence),
    files,
    pages,
    placeholders,
    checksum: hashText(row.checksum),
  };
  const { checksum, ...body } = manifest;
  if (bodyDigest(body) !== checksum) {
    throw new RangeError("handoff manifest checksum does not match");
  }
  return manifest;
}

function assertWindowSafety(window: Window): void {
  if (!Number.isInteger(window.station) || window.station < 1 || window.station > 65_535
      || !Number.isInteger(window.start) || !Number.isInteger(window.end)
      || window.start < 0 || window.end > 20_000_000 || window.end <= window.start) {
    throw new RangeError("invalid handoff window");
  }
}

function readCoverage(value: unknown): CoverageReport {
  const row = objectOf(value);
  const status = row.status;
  if (typeof status !== "string" || ![
    "complete", "partial", "unmeasured", "no-plan", "plan-conflict", "off-grid",
  ].includes(status)) {
    throw new RangeError("invalid handoff coverage");
  }
  if (status === "no-plan" || status === "plan-conflict" || status === "off-grid") {
    return { status, window: readWindowFrom(row.window), evidence: readRefs(row.evidence) };
  }
  const window = readWindowFrom(row.window);
  if (!Array.isArray(row.intervals) || !Array.isArray(row.gaps)) {
    throw new RangeError("invalid handoff coverage detail");
  }
  return {
    status: status as AvailableCoverage["status"],
    window,
    revision: natural(row.revision, "coverage revision", 0xffff),
    interval: natural(row.interval, "coverage interval", 60),
    band: natural(row.band, "coverage band", 50_000),
    cells: natural(row.cells, "coverage cells", 1440),
    measuredCells: natural(row.measuredCells, "coverage measured cells", 1440, true),
    intervals: row.intervals.map(item => {
      const interval = objectOf(item);
      if (!Array.isArray(interval.devices)) {
        throw new RangeError("invalid coverage devices");
      }
      return {
        start: natural(interval.start, "coverage start", Number.MAX_SAFE_INTEGER, true),
        end: natural(interval.end, "coverage end", Number.MAX_SAFE_INTEGER),
        count: natural(interval.count, "coverage count", 1440),
        amount: natural(interval.amount, "coverage amount", Number.MAX_SAFE_INTEGER, true),
        peak: natural(interval.peak, "coverage peak", 50_000, true),
        firstPeakAt: natural(interval.firstPeakAt, "coverage peak tick", Number.MAX_SAFE_INTEGER, true),
        devices: interval.devices.map(device => natural(device, "coverage device", 0xffff)),
      };
    }),
    gaps: row.gaps.map(item => {
      const gap = objectOf(item);
      const reason = gap.reason;
      if (typeof reason !== "string" || ![
        "explicit-missing", "no-sample", "reading-conflict", "correction-conflict",
        "no-device", "handoff-conflict",
      ].includes(reason)) {
        throw new RangeError("invalid coverage gap reason");
      }
      return {
        start: natural(gap.start, "gap start", Number.MAX_SAFE_INTEGER, true),
        end: natural(gap.end, "gap end", Number.MAX_SAFE_INTEGER),
        count: natural(gap.count, "gap count", 1440),
        reason: reason as Exclude<CellStatus, "measured">,
      };
    }),
    total: row.total === null ? null : natural(row.total, "coverage total", Number.MAX_SAFE_INTEGER, true),
    bandReached: row.bandReached === null ? null : row.bandReached === true,
  };
}

function readWindowFrom(value: unknown): Window {
  const row = objectOf(value);
  return {
    station: natural(row.station, "station", 0xffff),
    start: natural(row.start, "start", Number.MAX_SAFE_INTEGER, true),
    end: natural(row.end, "end", Number.MAX_SAFE_INTEGER),
  };
}

export type HandoffAcceptance =
  | { accepted: true; bytes: number; window: Window; files: number; cells: number; placeholders: number }
  | { accepted: false; reason: "package-format" | "over-limit" | "inconsistent"; diagnostic: string };

export function acceptHandoffPackage(bytes: Buffer, maxBytes?: number): HandoffAcceptance {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new RangeError("invalid handoff byte limit");
  }
  if (maxBytes !== undefined && bytes.length > maxBytes) {
    return { accepted: false, reason: "over-limit", diagnostic: "handoff package exceeds the byte limit" };
  }
  let decoded: HandoffDecode;
  try {
    decoded = decodeHandoffPackage(bytes);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { accepted: false, reason: "package-format", diagnostic: error.message };
  }
  try {
    const archive = collect(decoded.payloads);
    const problem = inconsistent(decoded.manifest, archive);
    if (problem) {
      return { accepted: false, reason: "inconsistent", diagnostic: problem };
    }
  } catch (error) {
    if (!(error instanceof RangeError) && !(error instanceof TypeError)) {
      throw error;
    }
    return {
      accepted: false,
      reason: "inconsistent",
      diagnostic: error instanceof Error ? error.message : "handoff replay failed",
    };
  }
  return {
    accepted: true,
    bytes: bytes.length,
    window: decoded.manifest.window,
    files: decoded.manifest.files.length,
    cells: decoded.manifest.cells.length,
    placeholders: decoded.manifest.placeholders.length,
  };
}

/**
 * Replay the delivered payloads and compare everything the manifest asserts
 * about the window. A package that cannot reproduce its own claims, or that
 * smuggles a gap in as a zero reading, is rejected.
 */
function inconsistent(manifest: HandoffManifest, archive: Archive): string | null {
  const series = readSeries(archive, manifest.window);
  const coverage = summariseSeries(series);
  const cells = collectCells(series);
  const expected = {
    window: manifest.window,
    ...projectSeries(series),
    cells,
    handoffs: describeHandoffs(archive, manifest.window),
    coverage,
    evidence: collectEvidence(series, cells),
  };
  const claimed = {
    window: manifest.window,
    seriesStatus: manifest.seriesStatus,
    revision: manifest.revision,
    interval: manifest.interval,
    band: manifest.band,
    planSources: manifest.planSources,
    cells: manifest.cells,
    handoffs: manifest.handoffs,
    coverage: manifest.coverage,
    evidence: pageEvidence(manifest),
  };
  if (bodyDigest(expected) !== bodyDigest(claimed)) {
    return "handoff manifest does not match a replay of its own payloads";
  }
  const delivered = new Set(manifest.pages.map(page => page.original.volume + ":" + page.original.sequence));
  for (const cell of manifest.cells) {
    for (const ref of [...cell.sources, ...cell.amendments]) {
      if (!delivered.has(ref.volume + ":" + ref.sequence)) {
        return "handoff cites a page it did not deliver";
      }
    }
  }
  for (const ref of manifest.planSources) {
    if (!delivered.has(ref.volume + ":" + ref.sequence)) {
      return "handoff cites a page it did not deliver";
    }
  }
  return null;
}

export type OriginByteCheck =
  | { status: "found"; original: PageRef; byteStart: number; byteEnd: number }
  | { status: "missing-volume" | "missing-page" | "digest-changed" | "range-changed"; original: PageRef };

export interface HandoffTrace {
  verified: boolean;
  reason?: "package-format" | "inconsistent" | "originals-changed";
  bytes: number;
  pages: OriginByteCheck[];
  placeholders: {
    volume: number;
    sequence: number;
    reason: PlaceholderReason;
    status: "found" | "missing";
  }[];
}

/**
 * Check a handoff against the archive it was cut from. Every delivered page
 * must still be found at the declared byte range of the declared original,
 * and every placeholder must still be a rejected page of that volume.
 */
export function traceHandoff(archive: Archive, bytes: Buffer, maxBytes?: number): HandoffTrace {
  const basis = { bytes: Buffer.isBuffer(bytes) ? bytes.length : 0, pages: [], placeholders: [] };
  const acceptance = acceptHandoffPackage(bytes, maxBytes);
  if (!acceptance.accepted) {
    return {
      verified: false,
      reason: acceptance.reason === "over-limit" ? "package-format" : acceptance.reason,
      ...basis,
    };
  }
  const { manifest } = decodeHandoffPackage(bytes);
  const pages: OriginByteCheck[] = manifest.pages.map(page => {
    const original = archive.originals.get(page.original.volume);
    if (!original || manifest.files.find(file => file.volume === page.original.volume)?.originalDigest !== original.digest) {
      return original ? { status: "digest-changed", original: page.original } : { status: "missing-volume", original: page.original };
    }
    const source = original.pages.find(item => item.ref.sequence === page.original.sequence);
    if (!source) {
      return { status: "missing-page", original: page.original };
    }
    if (source.ref.hash !== page.original.hash) {
      return { status: "digest-changed", original: page.original };
    }
    if (source.offset !== page.byteStart || source.offset + source.length !== page.byteEnd) {
      return { status: "range-changed", original: page.original };
    }
    return { status: "found", original: page.original, byteStart: page.byteStart, byteEnd: page.byteEnd };
  });
  const placeholders = manifest.placeholders.map(page => {
    const original = archive.originals.get(page.volume);
    const match = original?.rejected.find(item =>
      item.sequence === page.sequence && item.offset === page.byteStart && item.reason === page.reason);
    return {
      volume: page.volume,
      sequence: page.sequence,
      reason: page.reason,
      status: (match ? "found" : "missing") as "found" | "missing",
    };
  });
  const verified = pages.every(page => page.status === "found")
    && placeholders.every(page => page.status === "found");
  if (!verified) {
    return { verified: false, reason: "originals-changed", bytes: bytes.length, pages, placeholders };
  }
  return { verified: true, bytes: bytes.length, pages, placeholders };
}

/**
 * Build a range-scoped handoff. Only pages that can affect the requested
 * window are rebuilt into the package, damaged pages become placeholders, the
 * package is replayed, and the complete file must fit the caller's byte
 * budget before it is returned.
 */
export function handoffWindow(archive: Archive, window: Window, budget: number): HandoffResult {
  assertWindowSafety(window);
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 32 * 1024 * 1024) {
    throw new RangeError("invalid handoff byte budget");
  }
  const series = readSeries(archive, window);
  const coverage = summariseSeries(series);
  const relevant = archive.pages.filter(page => isRelevant(page, window, series)).sort(comparePage);
  if (!relevant.length) {
    return { handedOff: false, reason: "no-sources" };
  }
  const ids = Array.from(new Set(relevant.map(page => page.ref.volume))).sort((a, b) => a - b);
  const files: HandoffFile[] = [];
  const deliveredPages: HandoffPage[] = [];
  const placeholders: HandoffPlaceholder[] = [];
  const payloads: Buffer[] = [];
  for (const id of ids) {
    const original = archive.originals.get(id)!;
    const records = relevant.filter(page => page.ref.volume === id);
    let payload: Buffer;
    try {
      payload = encodeVolumePages(id, original.version, records.map(page => ({
        sequence: page.ref.sequence,
        record: page.record,
      })));
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      return { handedOff: false, reason: "cannot-convert", volume: id };
    }
    files.push({
      volume: id,
      version: original.version,
      originalDigest: original.digest,
      digest: bufferDigest(payload),
      bytes: payload.length,
      pages: records.length,
    });
    for (const page of records) {
      deliveredPages.push({
        original: page.ref,
        byteStart: page.offset,
        byteEnd: page.offset + page.length,
        kind: page.record.kind,
      });
    }
    placeholders.push(...placeholdersFor(id, original.rejected));
    payloads.push(payload);
  }
  const cells = collectCells(series);
  const manifest: HandoffManifestBody = {
    schema: 1,
    kind: "range-handoff",
    window,
    ...projectSeries(series),
    cells,
    handoffs: describeHandoffs(archive, window),
    coverage,
    evidence: collectEvidence(series, cells),
    files,
    pages: deliveredPages,
    placeholders,
  };
  const packageBytes = encodeHandoffPackage(manifest, payloads);
  if (packageBytes.length > budget) {
    return { handedOff: false, reason: "limit" };
  }
  const acceptance = acceptHandoffPackage(packageBytes, budget);
  if (!acceptance.accepted) {
    return { handedOff: false, reason: "cannot-replay", volume: ids[0] };
  }
  return {
    handedOff: true,
    handoff: {
      manifest: decodeHandoffPackage(packageBytes).manifest,
      payloads,
      bytesRead: packageBytes,
      bytes: packageBytes.length,
    },
  };
}
