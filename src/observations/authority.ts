import type { PageRef } from "../wire/volume.js";
import type { DeviceGrant, StationPlan } from "../wire/records.js";
import { pagesOf, type Archive } from "./intake.js";

export interface Window {
  station: number;
  start: number;
  end: number;
}

export interface DeclaredPlan {
  plan: StationPlan;
  evidence: PageRef[];
}

export interface RegisteredDevice {
  grant: DeviceGrant;
  evidence: PageRef[];
}

export type PlanResult =
  | { status: "available"; plan: DeclaredPlan }
  | { status: "no-plan" | "plan-conflict" | "off-grid"; evidence: PageRef[] };

export type DeviceResult =
  | { status: "authorised"; device: RegisteredDevice }
  | { status: "no-device" | "handoff-conflict"; evidence: PageRef[] };

export function assertWindow(window: Window): void {
  if (!Number.isInteger(window.station) || window.station < 1 || window.station > 65_535) {
    throw new RangeError("invalid station");
  }
  if (!Number.isInteger(window.start) || !Number.isInteger(window.end)
      || window.start < 0 || window.end > 20_000_000 || window.end <= window.start) {
    throw new RangeError("invalid observation window");
  }
}

function samePlan(a: StationPlan, b: StationPlan): boolean {
  return a.start === b.start && a.end === b.end && a.interval === b.interval && a.band === b.band;
}

export function choosePlan(archive: Archive, window: Window): PlanResult {
  assertWindow(window);
  const pages = pagesOf(archive, window.station, "plan");
  const candidates = pages.filter(({ record }) => record.start <= window.start && record.end >= window.end);
  if (!candidates.length) {
    return { status: "no-plan", evidence: [] };
  }
  let revision = 0;
  for (const candidate of candidates) {
    revision = Math.max(revision, candidate.record.revision);
  }
  const matching = candidates.filter(page => page.record.revision === revision);
  const first = matching[0].record;
  const evidence = matching.map(page => page.ref);
  if (matching.some(page => !samePlan(page.record, first))) {
    return { status: "plan-conflict", evidence };
  }
  if ((window.start - first.start) % first.interval !== 0
      || (window.end - first.start) % first.interval !== 0) {
    return { status: "off-grid", evidence };
  }
  return { status: "available", plan: { plan: first, evidence } };
}

function grantKey(grant: DeviceGrant): string {
  return [grant.device, grant.grant, grant.start, grant.end].join(":");
}

export function registerDevices(archive: Archive, station: number): RegisteredDevice[] {
  const groups = new Map<string, RegisteredDevice>();
  for (const { record, ref } of pagesOf(archive, station, "grant")) {
    const key = grantKey(record);
    const previous = groups.get(key);
    if (previous) {
      previous.evidence.push(ref);
    } else {
      groups.set(key, { grant: record, evidence: [ref] });
    }
  }
  return Array.from(groups.values());
}

export function authorisedDevice(devices: RegisteredDevice[], tick: number): DeviceResult {
  const matching = devices.filter(({ grant }) => grant.start <= tick && tick < grant.end);
  if (matching.length === 0) {
    return { status: "no-device", evidence: [] };
  }
  if (matching.length > 1) {
    return { status: "handoff-conflict", evidence: matching.flatMap(device => device.evidence) };
  }
  return { status: "authorised", device: matching[0] };
}

export interface DeviceInterval {
  start: number;
  end: number;
  authority: DeviceResult["status"];
  devices: number[];
}

export function describeHandoffs(archive: Archive, window: Window): DeviceInterval[] {
  assertWindow(window);
  const devices = registerDevices(archive, window.station);
  const endpoints = new Set([window.start, window.end]);
  for (const { grant } of devices) {
    if (window.start < grant.start && grant.start < window.end) {
      endpoints.add(grant.start);
    }
    if (window.start < grant.end && grant.end < window.end) {
      endpoints.add(grant.end);
    }
  }
  const ordered = Array.from(endpoints).sort((a, b) => a - b);
  const intervals: DeviceInterval[] = [];
  for (let index = 1; index < ordered.length; index++) {
    const start = ordered[index - 1];
    const active = devices
      .filter(({ grant }) => grant.start <= start && start < grant.end)
      .map(({ grant }) => grant.device);
    intervals.push({
      start,
      end: ordered[index],
      authority: authorisedDevice(devices, start).status,
      devices: Array.from(new Set(active)).sort((a, b) => a - b),
    });
  }
  return intervals;
}
