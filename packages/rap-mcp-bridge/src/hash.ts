import { createHash } from "node:crypto";

export type JsonValue = null | boolean | string | number | JsonValue[] | { [key: string]: JsonValue | undefined };

function encode(value: JsonValue, legacy: boolean): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non_finite_number");
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value.normalize("NFC"));
  if (Array.isArray(value)) return `[${value.map((item) => encode(item, legacy)).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => legacy ? a.localeCompare(b) : a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${encode(v as JsonValue, legacy)}`).join(",")}}`;
}

export function sha256Json(value: JsonValue): string {
  return `sha256:${createHash("sha256").update(canonicalize(value)).digest("hex")}`;
}

// Sort by UTF-16 code units. Distinct keys remain distinct even when collators tie.
export function canonicalize(value: JsonValue): string {
  return encode(value, false);
}

// Read compatibility only for receipts created by the old locale-dependent order.
export function matchesStoredHash(hash: string, value: JsonValue): boolean {
  return hash === sha256Json(value) || hash === `sha256:${createHash("sha256").update(encode(value, true)).digest("hex")}`;
}
