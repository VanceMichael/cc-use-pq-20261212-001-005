import { createHash } from "node:crypto";

/**
 * Deterministic JSON used to bind a handoff manifest to its exact contents.
 * Keys are sorted at every level so the checksum does not depend on field
 * order or on how a consumer re-serialised the document.
 */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(stableJson).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
  }
  const serialised = JSON.stringify(value);
  if (serialised === undefined) {
    throw new TypeError("document contains a non-JSON field");
  }
  return serialised;
}

export function bodyDigest(body: unknown): string {
  return createHash("sha256").update(stableJson(body)).digest("hex");
}

export function bufferDigest(bytes: Buffer | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
