/**
 * Global runtime config. Comes from environment variables (see .env.example).
 * Workflow-level safety settings live in the workflow YAML, not here.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

// Minimal .env loader so we don't need a dependency. Only sets vars that are
// not already present in the environment.
function loadDotEnv(file = ".env") {
  const path = resolve(process.cwd(), file);
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

const bool = (v: string | undefined, dflt = false) =>
  v === undefined ? dflt : ["1", "true", "yes", "on"].includes(v.toLowerCase());

export type DeliveryMode = "log" | "file" | "smtp";
export type SourceMode = "fixture" | "hubspot";

export interface Config {
  dbPath: string;
  source: SourceMode;
  delivery: DeliveryMode;
  from: string;
  replyTo: string | null;
  killSwitch: boolean;
  forceDryRun: boolean;
  hubspot: {
    token: string | null;
    subscriptionId: string | null;
  };
  smtp: {
    host: string | null;
    port: number;
    user: string | null;
    pass: string | null;
  };
  workflowsDir: string;
  templatesDir: string;
  fixturesPath: string;
  outboxDir: string;
}

export function loadConfig(): Config {
  return {
    dbPath: process.env.NUDNIK_DB || "./data/nudnik.db",
    source: (process.env.NUDNIK_SOURCE as SourceMode) || "fixture",
    delivery: (process.env.NUDNIK_DELIVERY as DeliveryMode) || "log",
    from: process.env.NUDNIK_FROM || "nudnik <noreply@example.com>",
    replyTo: process.env.NUDNIK_REPLY_TO || null,
    killSwitch: bool(process.env.NUDNIK_KILL_SWITCH),
    forceDryRun: bool(process.env.NUDNIK_DRY_RUN),
    hubspot: {
      token: process.env.HUBSPOT_TOKEN || null,
      subscriptionId: process.env.HUBSPOT_SUBSCRIPTION_ID || null,
    },
    smtp: {
      host: process.env.SMTP_HOST || null,
      port: Number(process.env.SMTP_PORT || 587),
      user: process.env.SMTP_USER || null,
      pass: process.env.SMTP_PASS || null,
    },
    workflowsDir: process.env.NUDNIK_WORKFLOWS_DIR || "./workflows",
    templatesDir: process.env.NUDNIK_TEMPLATES_DIR || "./templates",
    fixturesPath: process.env.NUDNIK_FIXTURES || "./fixtures/contacts.yml",
    outboxDir: process.env.NUDNIK_OUTBOX || "./outbox",
  };
}
