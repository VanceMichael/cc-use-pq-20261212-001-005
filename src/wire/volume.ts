import { createHash, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { CODEC_LIMITS, decodeRecord, encodeRecord, recordType, type RainRecord, type Version } from "./records.js";

export const VOLUME_LIMITS = {
  bytes: 8 * 1024 * 1024,
  pages: 4096,
  directoryEntry: 24,
  hashBytes: 12,
} as const;

const HEADER_BYTES = 16;
const SIGNATURE = Buffer.from("RAWD");
const HASH_BYTES = VOLUME_LIMITS.hashBytes;

export interface PageRef {
  volume: number;
  sequence: number;
  hash: string;
}

interface DirectoryEntry {
  sequence: number;
  offset: number;
  length: number;
  address: number;
  type: number;
  checksum: Buffer;
}

export interface Page {
  ref: PageRef;
  offset: number;
  length: number;
  record: RainRecord;
}

export interface RejectedPage {
  sequence: number;
  offset: number;
  /** Declared payload length when the locator still describes readable bytes. */
  length: number | null;
  /** Declared record type from the directory entry, when it can be read. */
  type: number;
  reason: "invalid-locator" | "sequence-conflict" | "overlap" | "checksum" | "bad-record";
}

export interface Volume {
  volume: number;
  version: Version;
  digest: string;
  pages: Page[];
  rejected: RejectedPage[];
}

function hash(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

function sequenceId(index: number): number {
  if (!Number.isInteger(index) || index < 1 || index > 0xffff) {
    throw new RangeError("sequence ID out of range");
  }
  return index;
}

function volumeId(id: number): number {
  if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) {
    throw new RangeError("volume ID out of range");
  }
  return id;
}

export interface SequencedRecord {
  sequence: number;
  record: RainRecord;
}

/**
 * Encode a volume whose directory keeps the caller's page sequence numbers.
 * A range-scoped handoff uses this to leave out pages it does not need while
 * still naming every retained page exactly as the original volume named it.
 */
export function encodeVolumePages(volume: number, version: Version, entries: readonly SequencedRecord[]): Buffer {
  volumeId(volume);
  if ((version !== 1 && version !== 2) || entries.length > VOLUME_LIMITS.pages) {
    throw new RangeError("unsupported volume version or page count");
  }
  const seen = new Set<number>();
  for (const entry of entries) {
    const sequence = sequenceId(entry.sequence);
    if (seen.has(sequence)) {
      throw new RangeError("duplicate page sequence");
    }
    seen.add(sequence);
  }
  const ordered = entries.toSorted((a, b) => a.sequence - b.sequence);
  const payloads = ordered.map(entry => encodeRecord(entry.record, version));
  const directoryBytes = ordered.length * VOLUME_LIMITS.directoryEntry;
  const size = HEADER_BYTES + directoryBytes + payloads.reduce((total, page) => total + page.length, 0);
  if (size > VOLUME_LIMITS.bytes) {
    throw new RangeError("volume too large");
  }
  const buffer = Buffer.alloc(size);
  SIGNATURE.copy(buffer, 0);
  buffer.writeUInt8(version, 4);
  buffer.writeUInt32BE(volume, 6);
  buffer.writeUInt16BE(ordered.length, 10);
  buffer.writeUInt32BE(directoryBytes, 12);
  let offset = HEADER_BYTES + directoryBytes;
  for (const [index, payload] of payloads.entries()) {
    const entry = HEADER_BYTES + index * VOLUME_LIMITS.directoryEntry;
    buffer.writeUInt16BE(sequenceId(ordered[index].sequence), entry);
    buffer.writeUInt8(recordType(ordered[index].record), entry + 2);
    buffer.writeUInt32BE(offset, entry + 4);
    buffer.writeUInt32BE(payload.length, entry + 8);
    hash(payload).copy(buffer, entry + 12, 0, HASH_BYTES);
    payload.copy(buffer, offset);
    offset += payload.length;
  }
  return buffer;
}

export function encodeVolume(volume: number, version: Version, records: RainRecord[]): Buffer {
  return encodeVolumePages(volume, version, records.map((record, index) => ({ sequence: index + 1, record })));
}

function readHeader(buffer: Buffer) {
  if (buffer.length < HEADER_BYTES || buffer.length > VOLUME_LIMITS.bytes) {
    throw new RangeError("volume length outside bounds");
  }
  if (!buffer.subarray(0, 4).equals(SIGNATURE)) {
    throw new RangeError("bad volume signature");
  }
  const rawVersion = buffer.readUInt8(4);
  if (rawVersion !== 1 && rawVersion !== 2) {
    throw new RangeError("unsupported volume version");
  }
  if (buffer.readUInt8(5) !== 0) {
    throw new RangeError("unknown volume flags");
  }
  const volume = volumeId(buffer.readUInt32BE(6));
  const count = buffer.readUInt16BE(10);
  const directoryBytes = buffer.readUInt32BE(12);
  const payloadStart = HEADER_BYTES + directoryBytes;
  if (count > VOLUME_LIMITS.pages || directoryBytes !== count * VOLUME_LIMITS.directoryEntry
      || payloadStart > buffer.length) {
    throw new RangeError("volume directory size is inconsistent");
  }
  return { volume, version: rawVersion, count, payloadStart } as const;
}

function locator(buffer: Buffer, index: number): DirectoryEntry {
  const address = HEADER_BYTES + index * VOLUME_LIMITS.directoryEntry;
  return {
    sequence: buffer.readUInt16BE(address),
    offset: buffer.readUInt32BE(address + 4),
    length: buffer.readUInt32BE(address + 8),
    type: buffer.readUInt8(address + 2),
    checksum: buffer.subarray(address + 12, address + 12 + HASH_BYTES),
    address,
  };
}

function hasValidBounds(entry: DirectoryEntry, start: number, end: number): boolean {
  return entry.sequence > 0 && entry.offset >= start && entry.length > 0
    && entry.length <= CODEC_LIMITS.pageBytes && entry.offset <= end
    && entry.length <= end - entry.offset;
}

function overlapAddresses(entries: DirectoryEntry[]): Set<number> {
  const ordered = entries.toSorted((a, b) => a.offset - b.offset || a.length - b.length);
  const overlap = new Set<number>();
  let longest: DirectoryEntry | undefined;
  for (const entry of ordered) {
    if (longest && entry.offset < longest.offset + longest.length) {
      overlap.add(longest.address);
      overlap.add(entry.address);
    }
    if (!longest || entry.offset + entry.length > longest.offset + longest.length) {
      longest = entry;
    }
  }
  return overlap;
}

export function decodeVolume(buffer: Buffer): Volume {
  const header = readHeader(buffer);
  const report: Volume = {
    volume: header.volume,
    version: header.version,
    digest: hash(buffer).toString("hex"),
    pages: [],
    rejected: [],
  };
  const bounded: DirectoryEntry[] = [];
  const sequenceCounts = new Map<number, number>();
  for (let index = 0; index < header.count; index++) {
    const entry = locator(buffer, index);
    sequenceCounts.set(entry.sequence, 1 + (sequenceCounts.get(entry.sequence) ?? 0));
    if (!hasValidBounds(entry, header.payloadStart, buffer.length)
        || buffer.readUInt8(entry.address + 3) !== 0) {
      report.rejected.push({
        sequence: entry.sequence,
        offset: entry.offset,
        length: null,
        type: entry.type,
        reason: "invalid-locator",
      });
    } else {
      bounded.push(entry);
    }
  }
  const overlapping = overlapAddresses(bounded);
  for (const entry of bounded) {
    const { sequence, offset, length } = entry;
    const reject = (reason: RejectedPage["reason"]) =>
      report.rejected.push({ sequence, offset, length, type: entry.type, reason });
    if (sequenceCounts.get(sequence) !== 1) {
      reject("sequence-conflict");
      continue;
    }
    if (overlapping.has(entry.address)) {
      reject("overlap");
      continue;
    }
    const payload = buffer.subarray(offset, offset + length);
    const digest = hash(payload);
    if (!timingSafeEqual(digest.subarray(0, HASH_BYTES), entry.checksum)) {
      reject("checksum");
      continue;
    }
    try {
      report.pages.push({
        ref: { volume: header.volume, sequence, hash: digest.toString("hex") },
        offset,
        length,
        record: decodeRecord(entry.type, payload, header.version),
      });
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      reject("bad-record");
    }
  }
  report.pages.sort((a, b) => a.ref.sequence - b.ref.sequence);
  report.rejected.sort((a, b) => a.sequence - b.sequence || a.offset - b.offset);
  return report;
}
