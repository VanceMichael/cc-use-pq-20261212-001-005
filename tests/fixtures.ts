import type { DeviceGrant, ObservationCorrection, Reading, SampleRun, StationPlan } from "../src/wire/records.js";
import { encodeVolume } from "../src/wire/volume.js";

export const window = { station: 17, start: 120, end: 160 };

export const plan = (overrides: Partial<StationPlan> = {}): StationPlan =>
  ({ kind: "plan", station: 17, revision: 2, start: 120, end: 160, interval: 10, band: 25, ...overrides });

export const grant = (overrides: Partial<DeviceGrant> = {}): DeviceGrant =>
  ({ kind: "grant", station: 17, device: 21, grant: 1, start: 120, end: 160, ...overrides });

export const samples = (readings: Reading[] = [0, 3, 5, 10], overrides: Partial<SampleRun> = {}): SampleRun =>
  ({ kind: "samples", station: 17, device: 21, grant: 1, start: 120, interval: 10, readings, ...overrides });

export const correction = (overrides: Partial<ObservationCorrection> = {}): ObservationCorrection =>
  ({ kind: "correction", station: 17, device: 21, grant: 1, tick: 130, approval: 2,
    before: 3, after: 15, ...overrides });

export const complete = () => encodeVolume(100, 1, [plan(), grant(), samples()]);
