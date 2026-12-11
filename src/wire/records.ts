import { Buffer } from "node:buffer";

export const CODEC_LIMITS = {
  pageBytes: 65_536,
  samplesPerPage: 720,
  station: 65_535,
  device: 65_535,
  reading: 50_000,
  tick: 20_000_000,
  revision: 65_535,
} as const;

export type Version = 1 | 2;
export type Reading = number | null;

export type StationPlan = {
  kind: "plan";
  station: number;
  revision: number;
  start: number;
  end: number;
  interval: number;
  band: number;
};

export type DeviceGrant = {
  kind: "grant";
  station: number;
  device: number;
  start: number;
  end: number;
  grant: number;
};

export type SampleRun = {
  kind: "samples";
  station: number;
  device: number;
  grant: number;
  start: number;
  interval: number;
  readings: Reading[];
};

export type ObservationCorrection = {
  kind: "correction";
  station: number;
  device: number;
  grant: number;
  tick: number;
  approval: number;
  before: Reading;
  after: Reading;
};

export type RainRecord = StationPlan | DeviceGrant | SampleRun | ObservationCorrection;

const MAX_U16 = 0xffff;
const KIND_BY_TYPE = {
  plan: 1,
  grant: 2,
  samples: 3,
  correction: 4,
} as const;

export function recordType(record: RainRecord): number {
  return KIND_BY_TYPE[record.kind];
}

function integerField(value: number, low: number, high: number, label: string): number {
  if (!Number.isInteger(value) || value < low || value > high) {
    throw new RangeError(label + " out of range");
  }
  return value;
}

function stationId(station: number): number {
  return integerField(station, 1, CODEC_LIMITS.station, "station");
}

function deviceId(device: number): number {
  return integerField(device, 1, CODEC_LIMITS.device, "device");
}

function tick(value: number): number {
  return integerField(value, 0, CODEC_LIMITS.tick, "tick");
}

function revision(value: number): number {
  return integerField(value, 1, CODEC_LIMITS.revision, "revision");
}

function readingCode(value: Reading): number {
  return value === null ? MAX_U16 : integerField(value, 0, CODEC_LIMITS.reading, "rain amount");
}

function readingValue(code: number): Reading {
  if (code === MAX_U16) {
    return null;
  }
  return readingCode(code);
}

function validInterval(value: number): number {
  return integerField(value, 1, 60, "interval");
}

function validRange(start: number, end: number): void {
  tick(start);
  tick(end);
  if (start >= end) {
    throw new RangeError("empty or reversed time range");
  }
}

function numberIO(version: Version) {
  return version === 1
    ? {
        u16: (b: Buffer, at: number) => b.readUInt16LE(at),
        u32: (b: Buffer, at: number) => b.readUInt32LE(at),
        write16: (b: Buffer, at: number, x: number) => b.writeUInt16LE(x, at),
        write32: (b: Buffer, at: number, x: number) => b.writeUInt32LE(x, at),
      }
    : {
        u16: (b: Buffer, at: number) => b.readUInt16BE(at),
        u32: (b: Buffer, at: number) => b.readUInt32BE(at),
        write16: (b: Buffer, at: number, x: number) => b.writeUInt16BE(x, at),
        write32: (b: Buffer, at: number, x: number) => b.writeUInt32BE(x, at),
      };
}

function expectLength(bytes: Buffer, length: number): void {
  if (bytes.length !== length) {
    throw new RangeError("record length does not match payload");
  }
}

export function decodeRecord(type: number, bytes: Buffer, version: Version): RainRecord {
  const io = numberIO(version);
  if (type === KIND_BY_TYPE.plan) {
    expectLength(bytes, 15);
    const start = io.u32(bytes, 4);
    const end = io.u32(bytes, 8);
    const interval = validInterval(bytes.readUInt8(12));
    validRange(start, end);
    if ((end - start) % interval !== 0) {
      throw new RangeError("plan boundaries are outside its grid");
    }
    return {
      kind: "plan",
      station: stationId(io.u16(bytes, 0)),
      revision: revision(io.u16(bytes, 2)),
      start,
      end,
      interval,
      band: integerField(io.u16(bytes, 13), 1, CODEC_LIMITS.reading, "band"),
    };
  }
  if (type === KIND_BY_TYPE.grant) {
    expectLength(bytes, 14);
    const start = io.u32(bytes, 6);
    const end = io.u32(bytes, 10);
    validRange(start, end);
    return {
      kind: "grant",
      station: stationId(io.u16(bytes, 0)),
      device: deviceId(io.u16(bytes, 2)),
      grant: revision(io.u16(bytes, 4)),
      start,
      end,
    };
  }
  if (type === KIND_BY_TYPE.samples) {
    if (bytes.length < 13) {
      throw new RangeError("sample header is incomplete");
    }
    const count = integerField(io.u16(bytes, 11), 1, CODEC_LIMITS.samplesPerPage, "sample count");
    expectLength(bytes, 13 + count * 2);
    const start = tick(io.u32(bytes, 6));
    const interval = validInterval(bytes.readUInt8(10));
    tick(start + interval * (count - 1));
    const readings: Reading[] = [];
    for (let at = 13; at < bytes.length; at += 2) {
      readings.push(readingValue(io.u16(bytes, at)));
    }
    return {
      kind: "samples",
      station: stationId(io.u16(bytes, 0)),
      device: deviceId(io.u16(bytes, 2)),
      grant: revision(io.u16(bytes, 4)),
      start,
      interval,
      readings,
    };
  }
  if (type === KIND_BY_TYPE.correction) {
    if (version === 1) {
      throw new RangeError("version one cannot contain corrections");
    }
    expectLength(bytes, 16);
    return {
      kind: "correction",
      station: stationId(io.u16(bytes, 0)),
      device: deviceId(io.u16(bytes, 2)),
      grant: revision(io.u16(bytes, 4)),
      tick: tick(io.u32(bytes, 6)),
      approval: revision(io.u16(bytes, 10)),
      before: readingValue(io.u16(bytes, 12)),
      after: readingValue(io.u16(bytes, 14)),
    };
  }
  throw new RangeError("unknown record type");
}

export function encodeRecord(record: RainRecord, version: Version): Buffer {
  const io = numberIO(version);
  const station = stationId(record.station);
  if (record.kind === "plan") {
    const bytes = Buffer.alloc(15);
    validRange(record.start, record.end);
    io.write16(bytes, 0, station);
    io.write16(bytes, 2, revision(record.revision));
    io.write32(bytes, 4, record.start);
    io.write32(bytes, 8, record.end);
    bytes.writeUInt8(validInterval(record.interval), 12);
    io.write16(bytes, 13, integerField(record.band, 1, CODEC_LIMITS.reading, "band"));
    decodeRecord(recordType(record), bytes, version);
    return bytes;
  }
  const device = deviceId(record.device);
  const grant = revision(record.grant);
  const size = record.kind === "grant"
    ? 14
    : record.kind === "samples"
      ? 13 + 2 * integerField(record.readings.length, 1, CODEC_LIMITS.samplesPerPage, "sample count")
      : 16;
  const bytes = Buffer.alloc(size);
  io.write16(bytes, 0, station);
  io.write16(bytes, 2, device);
  io.write16(bytes, 4, grant);
  if (record.kind === "grant") {
    validRange(record.start, record.end);
    io.write32(bytes, 6, record.start);
    io.write32(bytes, 10, record.end);
  } else if (record.kind === "samples") {
    io.write32(bytes, 6, tick(record.start));
    bytes.writeUInt8(validInterval(record.interval), 10);
    io.write16(bytes, 11, record.readings.length);
    for (const [index, value] of record.readings.entries()) {
      io.write16(bytes, 13 + index * 2, readingCode(value));
    }
  } else {
    io.write32(bytes, 6, tick(record.tick));
    io.write16(bytes, 10, revision(record.approval));
    io.write16(bytes, 12, readingCode(record.before));
    io.write16(bytes, 14, readingCode(record.after));
  }
  decodeRecord(recordType(record), bytes, version);
  return bytes;
}
