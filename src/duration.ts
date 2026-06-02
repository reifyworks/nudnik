/**
 * Duration parsing for step delays and timestamp operators.
 * v0 supports hours (h) and days (d), as in the spec: "48h", "3d".
 * Also accepts minutes (m) and seconds (s) for fast local testing.
 */
const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDuration(input: string): number {
  const text = String(input).trim();
  const match = /^(\d+)\s*([smhd])$/.exec(text);
  if (!match) {
    throw new Error(`Invalid duration: ${JSON.stringify(input)} (expected e.g. "48h" or "3d")`);
  }
  const amount = Number(match[1]);
  const unit = match[2]!;
  return amount * UNIT_MS[unit]!;
}

/** Parse a timestamp into epoch millis. Returns null on anything ambiguous (fail closed). */
export function parseTimestamp(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const str = String(value).trim();
  // HubSpot sometimes returns epoch-millis as a numeric string.
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return Number.isFinite(n) ? n : null;
  }
  const t = Date.parse(str);
  return Number.isNaN(t) ? null : t;
}
