import type { PageRef } from "../wire/volume.js";
import type { Window } from "./authority.js";
import { readSeries, type CellStatus, type ObservationCell, type Series } from "./effective.js";
import { type Archive } from "./intake.js";

export interface CoverageInterval {
  start: number;
  end: number;
  count: number;
  amount: number;
  peak: number;
  firstPeakAt: number;
  devices: number[];
}

export type GapStatus = Exclude<CellStatus, "measured">;
export interface Gap {
  start: number;
  end: number;
  count: number;
  reason: GapStatus;
}

export interface AvailableCoverage {
  status: "complete" | "partial" | "unmeasured";
  window: Window;
  revision: number;
  interval: number;
  band: number;
  cells: number;
  measuredCells: number;
  intervals: CoverageInterval[];
  gaps: Gap[];
  total: number | null;
  bandReached: boolean | null;
}

export type CoverageReport = AvailableCoverage | {
  status: "no-plan" | "plan-conflict" | "off-grid";
  window: Window;
  evidence: PageRef[];
};

function openInterval(cell: ObservationCell, interval: number, reading: number): CoverageInterval {
  return {
    start: cell.tick,
    end: cell.tick + interval,
    count: 1,
    amount: reading,
    peak: reading,
    firstPeakAt: cell.tick,
    devices: cell.device === null ? [] : [cell.device],
  };
}

function extendInterval(row: CoverageInterval, cell: ObservationCell, interval: number, reading: number): void {
  row.end = cell.tick + interval;
  row.count++;
  row.amount += reading;
  if (reading > row.peak) {
    row.peak = reading;
    row.firstPeakAt = cell.tick;
  }
  if (cell.device !== null && !row.devices.includes(cell.device)) {
    row.devices.push(cell.device);
    row.devices.sort((a, b) => a - b);
  }
}

export function summariseSeries(series: Series): CoverageReport {
  if (series.status !== "available") {
    return { status: series.status, window: series.window, evidence: series.planSources };
  }
  const { window, revision, interval, band, cells } = series;
  const intervals: CoverageInterval[] = [];
  const gaps: Gap[] = [];
  let measuredCells = 0;
  let sum = 0;
  for (const cell of cells) {
    if (cell.status === "measured" && cell.reading !== null) {
      const current = intervals.at(-1);
      if (current && current.end === cell.tick) {
        extendInterval(current, cell, interval, cell.reading);
      } else {
        intervals.push(openInterval(cell, interval, cell.reading));
      }
      measuredCells++;
      sum += cell.reading;
      continue;
    }
    if (cell.status === "measured") {
      throw new TypeError("measured cell has no value");
    }
    const last = gaps.at(-1);
    if (last && last.end === cell.tick && last.reason === cell.status) {
      last.end += interval;
      last.count++;
    } else {
      gaps.push({ start: cell.tick, end: cell.tick + interval, count: 1, reason: cell.status });
    }
  }
  const status = measuredCells === cells.length ? "complete" : measuredCells === 0 ? "unmeasured" : "partial";
  return {
    status,
    window,
    revision,
    interval,
    band,
    cells: cells.length,
    measuredCells,
    intervals,
    gaps,
    total: status === "complete" ? sum : null,
    bandReached: status === "complete" ? sum >= band : null,
  };
}

export function checkCoverage(archive: Archive, window: Window): CoverageReport {
  return summariseSeries(readSeries(archive, window));
}

export interface CoverageComparison {
  comparable: boolean;
  difference: number | null;
  left: CoverageReport["status"];
  right: CoverageReport["status"];
  changes: { tick: number; left: number; right: number; difference: number }[];
}

export function compareCoverage(left: Archive, right: Archive, window: Window): CoverageComparison {
  const a = readSeries(left, window);
  const b = readSeries(right, window);
  const x = summariseSeries(a);
  const y = summariseSeries(b);
  const unavailable: CoverageComparison = {
    comparable: false,
    difference: null,
    left: x.status,
    right: y.status,
    changes: [],
  };
  if (a.status !== "available" || b.status !== "available"
      || x.status !== "complete" || y.status !== "complete"
      || a.interval !== b.interval) {
    return unavailable;
  }
  const changes: CoverageComparison["changes"] = [];
  for (const [i, cell] of a.cells.entries()) {
    const before = cell.reading;
    const after = b.cells[i].reading;
    if (before === null || after === null) {
      throw new TypeError("complete window expected measured cells");
    }
    if (before !== after) {
      changes.push({ tick: cell.tick, left: before, right: after, difference: after - before });
    }
  }
  return {
    comparable: true,
    difference: y.total! - x.total!,
    left: x.status,
    right: y.status,
    changes,
  };
}
