import { decodeVolume, type Page, type Volume } from "../wire/volume.js";

export const ARCHIVE_LIMITS = {
  volumes: 32,
  bytes: 24 * 1024 * 1024,
  possibleReadings: 120_000,
  requestedCells: 1440,
} as const;

export type SourceProblem = {
  input: number;
  reason: "unreadable" | "conflicting-original";
  diagnostic: string;
  volume?: number;
};

export type Archive = {
  originals: Map<number, Volume>;
  duplicates: Map<number, number>;
  problems: SourceProblem[];
  pages: Page[];
};

export function collect(inputs: readonly Buffer[]): Archive {
  if (inputs.length > ARCHIVE_LIMITS.volumes) {
    throw new RangeError("too many observation volumes");
  }
  const size = inputs.reduce((total, input) => total + input.length, 0);
  if (size > ARCHIVE_LIMITS.bytes) {
    throw new RangeError("observation archive exceeds input budget");
  }
  const grouped = new Map<number, { volume: Volume; input: number }[]>();
  const problems: SourceProblem[] = [];
  for (const [index, input] of inputs.entries()) {
    try {
      const volume = decodeVolume(input);
      const previous = grouped.get(volume.volume) ?? [];
      previous.push({ volume, input: index });
      grouped.set(volume.volume, previous);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      problems.push({ input: index, reason: "unreadable", diagnostic: error.message });
    }
  }
  const duplicates = new Map<number, number>();
  const originals = new Map<number, Volume>();
  const pages: Page[] = [];
  let observations = 0;
  for (const [id, copies] of grouped) {
    const first = copies[0].volume;
    if (copies.some(copy => copy.volume.digest !== first.digest)) {
      for (const copy of copies) {
        problems.push({
          input: copy.input,
          volume: id,
          reason: "conflicting-original",
          diagnostic: "volume number reused with different bytes",
        });
      }
      continue;
    }
    if (copies.length > 1) {
      duplicates.set(id, copies.length - 1);
    }
    originals.set(id, first);
    for (const page of first.pages) {
      if (page.record.kind === "samples") {
        observations += page.record.readings.length;
        if (observations > ARCHIVE_LIMITS.possibleReadings) {
          throw new RangeError("observation archive exceeds sample budget");
        }
      }
      pages.push(page);
    }
  }
  problems.sort((a, b) => a.input - b.input);
  pages.sort(compareOriginals);
  return { originals, duplicates, problems, pages };
}

export function compareOriginals(a: Page, b: Page): number {
  return a.ref.volume - b.ref.volume || a.ref.sequence - b.ref.sequence;
}

export type RecordPage<K extends Page["record"]["kind"]> = Page & {
  record: Extract<Page["record"], { kind: K }>;
};

export function pagesOf<K extends Page["record"]["kind"]>(
  archive: Archive,
  station: number,
  kind: K,
): RecordPage<K>[] {
  return archive.pages.filter((page): page is RecordPage<K> =>
    page.record.station === station && page.record.kind === kind);
}

export function stationNumbers(archive: Archive): number[] {
  return Array.from(new Set(archive.pages.map(page => page.record.station))).sort((a, b) => a - b);
}
