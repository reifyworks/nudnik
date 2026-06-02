/**
 * Local fixture source. Reads fixtures/contacts.yml so the whole engine runs
 * end-to-end with no HubSpot credentials. Supports relative createdate tokens
 * like "now-50h" so steps can be due immediately for demos/tests.
 */
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { ContactSource, NormalizedContact, Workflow } from "./types";

interface FixtureRecord {
  id: string;
  properties: Record<string, string | null>;
  consent?: { determined?: boolean; sendable?: boolean; reason?: string };
}

/** Resolve "now", "now-50h", "now+2d" tokens to ISO strings. Other values pass through. */
function resolveToken(value: string | null): string | null {
  if (typeof value !== "string") return value;
  const m = /^now(?:\s*([+-])\s*(\d+)\s*([smhd]))?$/.exec(value.trim());
  if (!m) return value;
  let ms = Date.now();
  if (m[1]) {
    const unit: Record<string, number> = { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 };
    const delta = Number(m[2]) * unit[m[3]!]!;
    ms += m[1] === "-" ? -delta : delta;
  }
  return new Date(ms).toISOString();
}

function normalize(rec: FixtureRecord): NormalizedContact {
  const properties: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(rec.properties ?? {})) {
    properties[k] = k === "createdate" || k.endsWith("_at") ? resolveToken(v) : v;
  }
  const c = rec.consent ?? {};
  const determined = c.determined ?? true;
  return {
    id: rec.id,
    email: properties.email ?? null,
    properties,
    consent: {
      determined,
      sendable: determined ? c.sendable ?? true : false,
      reason: c.reason ?? (determined ? undefined : "undetermined"),
    },
  };
}

export class FixtureClient implements ContactSource {
  private records: FixtureRecord[];

  constructor(fixturesPath: string) {
    const parsed = parseYaml(readFileSync(fixturesPath, "utf8"));
    this.records = Array.isArray(parsed?.contacts) ? parsed.contacts : [];
  }

  async search(_workflow: Workflow): Promise<NormalizedContact[]> {
    return this.records.map(normalize);
  }

  async get(contactId: string, _workflow: Workflow): Promise<NormalizedContact | null> {
    const rec = this.records.find((r) => r.id === contactId);
    return rec ? normalize(rec) : null;
  }
}
