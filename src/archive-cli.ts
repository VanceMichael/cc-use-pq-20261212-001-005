import { open, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { assertWindow, describeHandoffs, type Window } from "./observations/authority.js";
import { checkCoverage, compareCoverage } from "./observations/coverage.js";
import { readSeries } from "./observations/effective.js";
import { ARCHIVE_LIMITS, collect, type Archive } from "./observations/intake.js";
import { reportInventory, traceReceipt } from "./release/provenance.js";
import { releaseWindow, verifyReceipt } from "./release/receipt.js";
import { convertVolume } from "./release/export.js";
import { acceptHandoffPackage, handoffWindow, traceHandoff } from "./release/handoff.js";
import { VOLUME_LIMITS } from "./wire/volume.js";

async function readBounded(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size < 0 || stats.size > limit) {
      throw new RangeError("file exceeds available budget: " + path);
    }
    const target = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < target.length) {
      const { bytesRead } = await handle.read(target, offset, target.length - offset, offset);
      if (!bytesRead) {
        throw new RangeError("file changed while reading: " + path);
      }
      offset += bytesRead;
    }
    const tail = await handle.read(Buffer.alloc(1), 0, 1, offset);
    if (tail.bytesRead !== 0) {
      throw new RangeError("file changed while reading: " + path);
    }
    return target;
  } finally {
    await handle.close();
  }
}

async function loadArchive(files: string[]): Promise<Archive> {
  if (!files.length || files.length > ARCHIVE_LIMITS.volumes) {
    throw new RangeError("choose between one and 32 volume paths");
  }
  const volumes: Buffer[] = [];
  let left: number = ARCHIVE_LIMITS.bytes;
  for (const path of files) {
    const source = await readBounded(path, Math.min(left, VOLUME_LIMITS.bytes));
    volumes.push(source);
    left -= source.length;
  }
  return collect(volumes);
}

function natural(value: string | undefined, label: string): number {
  if (!value || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new RangeError("invalid " + label);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new RangeError("invalid " + label);
  }
  return number;
}

function parseWindow(args: string[]): Window {
  const window = {
    station: natural(args[0], "station"),
    start: natural(args[1], "start"),
    end: natural(args[2], "end"),
  };
  assertWindow(window);
  return window;
}

async function loadHandoff(file: string | undefined): Promise<Buffer> {
  if (!file) {
    throw new RangeError("specify a handoff package path");
  }
  return readBounded(file, 32 * 1024 * 1024);
}

async function loadReceipt(file: string | undefined): Promise<unknown> {
  if (!file) {
    throw new RangeError("specify a receipt path");
  }
  const content = await readBounded(file, 24 * 1024 * 1024);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
}

export const USAGE = [
  "inventory VOLUME...",
  "coverage|series|handoffs|release STATION START END VOLUME...",
  "verify|trace RECEIPT VOLUME...",
  "compare STATION START END OLD_VOLUME... -- NEW_VOLUME...",
  "convert VOLUME_ID VERSION OUTPUT VOLUME...",
  "handoff|accept STATION START END MAX_BYTES OUTPUT [VOLUME...|HANDOFF]",
  "trace-handoff HANDOFF MAX_BYTES VOLUME...",
].join("\n");

export async function cli(args: string[]): Promise<unknown> {
  const [mode, ...inputs] = args;
  if (mode === "inventory") {
    return reportInventory(await loadArchive(inputs));
  }
  if (mode === "verify" || mode === "trace") {
    const receipt = await loadReceipt(inputs[0]);
    const archive = await loadArchive(inputs.slice(1));
    return mode === "verify" ? verifyReceipt(archive, receipt) : traceReceipt(archive, receipt);
  }
  if (mode === "convert") {
    const id = natural(inputs[0], "volume");
    const version = natural(inputs[1], "version");
    const output = inputs[2];
    if ((version !== 1 && version !== 2) || !output) {
      throw new RangeError("specify a supported version and an output path");
    }
    const archive = await loadArchive(inputs.slice(3));
    const original = archive.originals.get(id);
    if (!original) {
      throw new RangeError("volume not available");
    }
    const result = convertVolume(original, version);
    if (!result.ok) {
      return result;
    }
    await writeFile(output, result.buffer, { flag: "wx" });
    return { ok: true, records: result.records, bytes: result.buffer.length };
  }
  if (mode === "compare") {
    const window = parseWindow(inputs);
    const split = inputs.indexOf("--", 3);
    if (split < 4 || split === inputs.length - 1) {
      throw new RangeError("separate old and new archives using --");
    }
    const [left, right] = await Promise.all([
      loadArchive(inputs.slice(3, split)),
      loadArchive(inputs.slice(split + 1)),
    ]);
    return compareCoverage(left, right, window);
  }
  if (mode === "handoff") {
    const window = parseWindow(inputs);
    const maxBytes = natural(inputs[3], "maximum bytes");
    const output = inputs[4];
    if (!output) {
      throw new RangeError("specify a handoff output path");
    }
    const archive = await loadArchive(inputs.slice(5));
    const result = handoffWindow(archive, window, maxBytes);
    if (!result.handedOff) {
      return result;
    }
    await writeFile(output, result.handoff.bytesRead, { flag: "wx" });
    return {
      handedOff: true,
      bytes: result.handoff.bytes,
      files: result.handoff.manifest.files.length,
      cells: result.handoff.manifest.cells.length,
      placeholders: result.handoff.manifest.placeholders.length,
      coverage: result.handoff.manifest.coverage.status,
      manifest: result.handoff.manifest,
    };
  }
  if (mode === "accept") {
    // A receiver with only the offline package can check it without the originals.
    const maxBytes = natural(inputs[0], "maximum bytes");
    const result = acceptHandoffPackage(await loadHandoff(inputs[1]), maxBytes);
    return result;
  }
  if (mode === "trace-handoff") {
    const maxBytes = natural(inputs[1], "maximum bytes");
    const archive = await loadArchive(inputs.slice(2));
    return traceHandoff(archive, await loadHandoff(inputs[0]), maxBytes);
  }
  if (mode === "coverage" || mode === "series" || mode === "handoffs" || mode === "release") {
    const window = parseWindow(inputs);
    const archive = await loadArchive(inputs.slice(3));
    if (mode === "series") {
      return readSeries(archive, window);
    }
    if (mode === "coverage") {
      return checkCoverage(archive, window);
    }
    if (mode === "handoffs") {
      return describeHandoffs(archive, window);
    }
    return releaseWindow(archive, window);
  }
  throw new RangeError(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await cli(process.argv.slice(2));
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  }
}
