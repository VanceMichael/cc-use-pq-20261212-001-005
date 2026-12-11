import type { PageRef } from "../wire/volume.js";
import { type Archive, stationNumbers } from "../observations/intake.js";
import { type Receipt, parseReceipt, verifyReceipt } from "./receipt.js";

export type Origin =
  | { status: "missing-volume" | "missing-page" | "digest-changed"; ref: PageRef }
  | {
      status: "found";
      ref: PageRef;
      station: number;
      type: "plan" | "grant" | "samples" | "correction";
      byteStart: number;
      byteEnd: number;
    };

export function locateOrigins(archive: Archive, references: readonly PageRef[]): Origin[] {
  return references.map(ref => {
    const original = archive.originals.get(ref.volume);
    if (!original) {
      return { status: "missing-volume", ref };
    }
    const page = original.pages.find(item => item.ref.sequence === ref.sequence);
    if (!page) {
      return { status: "missing-page", ref };
    }
    if (page.ref.hash !== ref.hash) {
      return { status: "digest-changed", ref };
    }
    return {
      status: "found",
      ref,
      station: page.record.station,
      type: page.record.kind,
      byteStart: page.offset,
      byteEnd: page.offset + page.length,
    };
  });
}

export function traceReceipt(archive: Archive, input: unknown): {
  verified: boolean;
  receipt: Receipt;
  locations: Origin[];
} {
  const receipt = parseReceipt(input);
  return {
    verified: verifyReceipt(archive, receipt).verified,
    receipt,
    locations: locateOrigins(archive, receipt.evidence),
  };
}

export function reportInventory(archive: Archive) {
  const volumes = Array.from(archive.originals.values())
    .sort((a, b) => a.volume - b.volume)
    .map(volume => ({
      volume: volume.volume,
      version: volume.version,
      digest: volume.digest,
      pageCount: volume.pages.length,
      duplicates: archive.duplicates.get(volume.volume) ?? 0,
      damagedPages: volume.rejected,
    }));
  return {
    stations: stationNumbers(archive),
    volumes,
    unreadable: archive.problems,
  };
}
