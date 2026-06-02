#!/usr/bin/env node
/**
 * nudnik CLI.
 *
 *   nudnik migrate                       create/upgrade the SQLite schema
 *   nudnik workflows                     list workflows + validation status
 *   nudnik tick [--live] [--workflow id] run one full cycle (dry-run unless --live)
 *   nudnik run  [--interval 60] [--live] loop tick forever (cron alternative)
 *   nudnik eval --contact ID [--workflow id]   evaluate one contact, no side effects
 *   nudnik preview --template KEY --contact ID render a template to stdout
 *   nudnik inspect --contact ID          show enrollment + steps + send history
 */
import { loadConfig, type Config } from "./config";
import { Db } from "./db/index";
import { loadWorkflows, type Workflow } from "./workflow";
import { Engine, templateContext } from "./engine";
import { FixtureClient } from "./hubspot/fixtureClient";
import { HubSpotClient } from "./hubspot/hubspotClient";
import { makeMailer } from "./mailer";
import { evaluate } from "./rules";
import { renderTemplate } from "./templates";
import type { ContactSource } from "./hubspot/types";
import { log } from "./logger";

function parseArgs(argv: string[]) {
  const cmd = argv[0];
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    }
  }
  return { cmd, flags };
}

function makeSource(config: Config): ContactSource {
  if (config.source === "hubspot") {
    if (!config.hubspot.token) throw new Error("NUDNIK_SOURCE=hubspot but HUBSPOT_TOKEN is not set");
    return new HubSpotClient(config.hubspot.token, config.hubspot.subscriptionId);
  }
  return new FixtureClient(config.fixturesPath);
}

function selectWorkflows(config: Config, id?: string): Workflow[] {
  const all = loadWorkflows(config.workflowsDir);
  return id ? all.filter((w) => w.id === id) : all;
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const fmt = (s: string) => `\x1b[1m${s}\x1b[0m`;

  switch (cmd) {
    case "migrate": {
      const db = new Db(config.dbPath);
      db.migrate();
      log.info("migrated", { db: config.dbPath });
      db.close();
      break;
    }

    case "workflows": {
      const all = loadWorkflows(config.workflowsDir);
      if (!all.length) {
        console.log("No workflows found in " + config.workflowsDir);
        break;
      }
      for (const w of all) {
        console.log(
          `${fmt(w.id)}  v${w.version}  ${w.enabled ? "\x1b[32menabled\x1b[0m" : "\x1b[90mdisabled\x1b[0m"}` +
            `  steps=${w.steps.map((s) => `${s.id}@${s.delay}`).join(",")}` +
            `  dry_run=${w.safety.dry_run}  hash=${w.definitionHash}`,
        );
      }
      break;
    }

    case "tick": {
      const db = new Db(config.dbPath);
      db.migrate();
      const engine = new Engine(db, config, makeSource(config), makeMailer(config));
      const live = flags.live === true;
      const workflows = selectWorkflows(config, flags.workflow as string | undefined);
      if (!workflows.length) {
        log.warn("no_workflows_selected", {});
        db.close();
        break;
      }
      log.info("tick_start", { live, delivery: config.delivery, source: config.source, workflows: workflows.length });
      for (const wf of workflows) {
        const s = await engine.tick(wf, { live });
        log.info("tick_workflow_done", { workflow: wf.id, ...s });
      }
      if (!live) console.log("\n(dry-run — nothing was actually delivered. Re-run with --live to send.)");
      db.close();
      break;
    }

    case "run": {
      const interval = Number(flags.interval ?? 60) * 1000;
      const live = flags.live === true;
      const db = new Db(config.dbPath);
      db.migrate();
      const engine = new Engine(db, config, makeSource(config), makeMailer(config));
      log.info("run_loop_start", { intervalMs: interval, live });
      const once = async () => {
        for (const wf of selectWorkflows(config, flags.workflow as string | undefined)) {
          const s = await engine.tick(wf, { live });
          log.info("tick_workflow_done", { workflow: wf.id, ...s });
        }
      };
      await once();
      setInterval(() => void once().catch((e) => log.error("tick_error", { error: (e as Error).message })), interval);
      break; // keep process alive via interval
    }

    case "eval": {
      const contactId = flags.contact as string;
      if (!contactId) throw new Error("--contact ID is required");
      const source = makeSource(config);
      const now = Date.now();
      for (const wf of selectWorkflows(config, flags.workflow as string | undefined)) {
        const contact = await source.get(contactId, wf as never);
        if (!contact) {
          console.log(`${fmt(wf.id)}: contact ${contactId} not found`);
          continue;
        }
        const r = evaluate(wf.match, contact.properties, now);
        console.log(`\n${fmt(wf.id)}  →  ${r.matched ? "\x1b[32mMATCH\x1b[0m" : "\x1b[31mno match\x1b[0m"} (${r.mode})`);
        for (const c of r.conditions) {
          console.log(`   ${c.passed ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m"} ${c.field} ${c.op}${c.value ? ` "${c.value}"` : ""}` + (c.reason ? `  (${c.reason})` : ""));
        }
        console.log(`   consent: determined=${contact.consent.determined} sendable=${contact.consent.sendable}${contact.consent.reason ? ` (${contact.consent.reason})` : ""}`);
      }
      break;
    }

    case "preview": {
      const contactId = flags.contact as string;
      const templateKey = flags.template as string;
      if (!contactId || !templateKey) throw new Error("--template KEY and --contact ID are required");
      const source = makeSource(config);
      const wf = selectWorkflows(config)[0];
      const contact = await source.get(contactId, (wf ?? {}) as never);
      if (!contact) throw new Error(`contact ${contactId} not found`);
      const rendered = renderTemplate(config.templatesDir, templateKey, templateContext(contact));
      console.log(`Subject: ${rendered.subject}\n${"─".repeat(60)}\n${rendered.text ?? ""}\n${"─".repeat(60)}\n[html ${rendered.html ? rendered.html.length + " bytes" : "none"}, hash ${rendered.templateHash}]`);
      break;
    }

    case "inspect": {
      const contactId = flags.contact as string;
      if (!contactId) throw new Error("--contact ID is required");
      const db = new Db(config.dbPath);
      db.migrate();
      const enrollments = db.all(`SELECT * FROM enrollments WHERE hubspot_contact_id = ?`, contactId);
      console.log(fmt(`Enrollments for ${contactId}:`));
      console.dir(enrollments, { depth: null });
      const steps = db.all(`SELECT step_id, status, due_at, sent_at, skip_reason, attempt_count FROM scheduled_steps WHERE hubspot_contact_id = ? ORDER BY due_at`, contactId);
      console.log(fmt("Steps:"));
      console.table(steps.map((s: any) => ({ ...s, due_at: new Date(s.due_at).toISOString(), sent_at: s.sent_at ? new Date(s.sent_at).toISOString() : null })));
      const attempts = db.all(`SELECT step_id, status, error_code, provider_message_id, created_at FROM send_attempts WHERE hubspot_contact_id = ? ORDER BY created_at`, contactId);
      console.log(fmt("Send attempts:"));
      console.table(attempts.map((a: any) => ({ ...a, created_at: new Date(a.created_at).toISOString() })));
      db.close();
      break;
    }

    default:
      console.log(`nudnik — local rules-based transactional email engine

Usage:
  nudnik migrate
  nudnik workflows
  nudnik tick [--live] [--workflow ID]
  nudnik run [--interval SECONDS] [--live] [--workflow ID]
  nudnik eval --contact ID [--workflow ID]
  nudnik preview --template KEY --contact ID
  nudnik inspect --contact ID
`);
      if (cmd) process.exitCode = 1;
  }
}

main().catch((e) => {
  log.error("fatal", { error: (e as Error).message });
  console.error(e);
  process.exit(1);
});
