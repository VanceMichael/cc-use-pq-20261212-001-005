import { readSeries, type CellStatus } from "./effective.js";
import { ARCHIVE_LIMITS, type Archive } from "./intake.js";
import { assertWindow, type Window } from "./authority.js";

export function compareStations(archive: Archive, first: Window, second: Window) {
  assertWindow(first);
  assertWindow(second);
  if (first.start !== second.start || first.end !== second.end || first.station === second.station) {
    throw new RangeError("compare two different stations over the same time window");
  }
  const left = readSeries(archive, first);
  const right = readSeries(archive, second);
  if (left.status !== "available" || right.status !== "available") {
    return { comparable: false as const, reason: "missing-plan" };
  }
  if (left.interval !== right.interval || left.cells.length > ARCHIVE_LIMITS.requestedCells) {
    return { comparable: false as const, reason: "different-grid" };
  }
  const readings: { tick: number; left: number; right: number; difference: number }[] = [];
  const unavailable: { tick: number; left: CellStatus; right: CellStatus }[] = [];
  for (const [index, l] of left.cells.entries()) {
    const r = right.cells[index];
    if (l.status !== "measured" || r.status !== "measured" || l.reading === null || r.reading === null) {
      unavailable.push({ tick: l.tick, left: l.status, right: r.status });
    } else {
      readings.push({ tick: l.tick, left: l.reading, right: r.reading, difference: l.reading - r.reading });
    }
  }
  return { comparable: true as const, readings, unavailable };
}
