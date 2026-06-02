/**
 * The engine. One `tick()` does a full cycle for each enabled workflow:
 *   1. scan candidate contacts and enroll first-matchers (schedule their steps)
 *   2. exit enrollments whose match became false
 *   3. send at most one due step per enrollment, re-checking everything first
 *   4. complete enrollments whose sequence is done
 *
 * Fail-closed everywhere: missing email/consent/timestamp/template all skip the
 * send. Idempotency is enforced by DB uniqueness + a pre-send status re-read.
 */
import { randomUUID } from "node:crypto";
import type { Config } from "./config";
import type { Db } from "./db/index";
import type { ContactSource, NormalizedContact } from "./hubspot/types";
import type { Mailer } from "./mailer";
import type { Workflow } from "./workflow";
import { evaluate, type MatchResult } from "./rules";
import { parseDuration, parseTimestamp } from "./duration";
import { renderTemplate } from "./templates";
import { log, maskEmail } from "./logger";

export interface TickSummary {
  evaluated: number;
  enrolled: number;
  exited: number;
  sent: number;
  skipped: number;
  failed: number;
  wouldSend: number;
}

interface StepRow {
  id: string;
  enrollment_id: string;
  workflow_id: string;
  workflow_version: number;
  hubspot_contact_id: string;
  step_id: string;
  template_key: string;
  due_at: number;
  status: string;
  attempt_count: number;
}

interface EnrollmentRow {
  id: string;
  status: string;
  workflow_version: number;
  anchor_at: number;
}

export class Engine {
  constructor(
    private db: Db,
    private config: Config,
    private source: ContactSource,
    private mailer: Mailer,
  ) {}

  // ---- audit -------------------------------------------------------------
  private event(
    type: string,
    severity: "debug" | "info" | "warn" | "error",
    fields: {
      workflow_id?: string;
      workflow_version?: number;
      hubspot_contact_id?: string;
      enrollment_id?: string;
      scheduled_step_id?: string;
      message?: string;
      metadata?: Record<string, unknown>;
    },
  ): void {
    this.db.run(
      `INSERT INTO workflow_events
        (id, workflow_id, workflow_version, hubspot_contact_id, enrollment_id,
         scheduled_step_id, event_type, severity, message, metadata_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(),
      fields.workflow_id ?? null,
      fields.workflow_version ?? null,
      fields.hubspot_contact_id ?? null,
      fields.enrollment_id ?? null,
      fields.scheduled_step_id ?? null,
      type,
      severity,
      fields.message ?? null,
      fields.metadata ? JSON.stringify(fields.metadata) : null,
      Date.now(),
    );
  }

  recordWorkflowVersion(wf: Workflow): void {
    const id = `${wf.id}:v${wf.version}`;
    const existing = this.db.get<{ definition_hash: string }>(
      "SELECT definition_hash FROM workflow_versions WHERE id = ?",
      id,
    );
    if (existing && existing.definition_hash !== wf.definitionHash) {
      log.warn("workflow_version_changed_without_bump", { id, was: existing.definition_hash, now: wf.definitionHash });
    }
    this.db.run(
      `INSERT INTO workflow_versions (id, workflow_id, version, definition_hash, enabled, definition_json, created_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, definition_hash = excluded.definition_hash`,
      id,
      wf.id,
      wf.version,
      wf.definitionHash,
      wf.enabled ? 1 : 0,
      JSON.stringify(wf),
      Date.now(),
    );
  }

  // ---- main loop ---------------------------------------------------------
  async tick(wf: Workflow, opts: { live: boolean; now?: number }): Promise<TickSummary> {
    const now = opts.now ?? Date.now();
    const summary: TickSummary = { evaluated: 0, enrolled: 0, exited: 0, sent: 0, skipped: 0, failed: 0, wouldSend: 0 };

    if (this.config.killSwitch) {
      log.warn("kill_switch_active", { workflow: wf.id });
      this.event("kill_switch", "warn", { workflow_id: wf.id, message: "kill switch active; no sends" });
      return summary;
    }
    if (!wf.enabled) {
      log.info("workflow_disabled", { workflow: wf.id });
      return summary;
    }

    this.recordWorkflowVersion(wf);

    // 1 + 2: scan, enroll, exit
    const contacts = await this.source.search(wf as never);
    for (const contact of contacts) {
      summary.evaluated++;
      this.evaluateContact(wf, contact, now, summary);
    }

    // 3: send due steps (at most one per enrollment this tick)
    for (const step of this.dueSteps(wf, now)) {
      await this.sendStep(wf, step, { live: opts.live, now }, summary);
    }

    // 4: complete finished sequences
    this.completeEnrollments(wf, now, summary);

    return summary;
  }

  private evaluateContact(wf: Workflow, contact: NormalizedContact, now: number, summary: TickSummary): void {
    const result = evaluate(wf.match, contact.properties, now);
    const enrollment = this.db.get<EnrollmentRow>(
      "SELECT * FROM enrollments WHERE workflow_id = ? AND hubspot_contact_id = ?",
      wf.id,
      contact.id,
    );

    if (!enrollment) {
      if (result.matched) this.enroll(wf, contact, result, now, summary);
      return;
    }

    this.db.run("UPDATE enrollments SET last_evaluated_at = ? WHERE id = ?", now, enrollment.id);
    if (enrollment.status === "active" && wf.exit.when_match_becomes_false && !result.matched) {
      this.exitEnrollment(wf, enrollment.id, contact.id, "match_became_false", now);
      summary.exited++;
    }
  }

  private enroll(wf: Workflow, contact: NormalizedContact, result: MatchResult, now: number, summary: TickSummary): void {
    // created-after guard: never enroll contacts older than the rollout cutoff.
    const anchorAt = parseTimestamp(contact.properties[wf.anchor.field]);
    if (anchorAt === null) {
      this.event("evaluation_failed", "warn", {
        workflow_id: wf.id,
        hubspot_contact_id: contact.id,
        message: `unparseable anchor "${wf.anchor.field}"`,
      });
      return;
    }
    if (wf.safety.created_after) {
      const cutoff = Date.parse(wf.safety.created_after);
      if (anchorAt < cutoff) {
        log.debug("skip_enroll_before_cutoff", { workflow: wf.id, contact: contact.id });
        return;
      }
    }

    this.db.tx(() => {
      const enrollmentId = randomUUID();
      this.db.run(
        `INSERT INTO enrollments
          (id, workflow_id, workflow_version, hubspot_contact_id, anchor_field, anchor_at,
           status, first_matched_at, last_evaluated_at, match_snapshot_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        enrollmentId,
        wf.id,
        wf.version,
        contact.id,
        wf.anchor.field,
        anchorAt,
        "active",
        now,
        now,
        JSON.stringify(result.conditions.map((c) => ({ field: c.field, op: c.op, passed: c.passed }))),
        now,
        now,
      );
      for (const step of wf.steps) {
        this.db.run(
          `INSERT INTO scheduled_steps
            (id, enrollment_id, workflow_id, workflow_version, hubspot_contact_id, step_id,
             template_key, due_at, status, attempt_count, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          randomUUID(),
          enrollmentId,
          wf.id,
          wf.version,
          contact.id,
          step.id,
          step.template,
          anchorAt + parseDuration(step.delay),
          "pending",
          0,
          now,
          now,
        );
      }
      this.event("enrollment_created", "info", {
        workflow_id: wf.id,
        workflow_version: wf.version,
        hubspot_contact_id: contact.id,
        enrollment_id: enrollmentId,
        message: `enrolled with ${wf.steps.length} steps`,
      });
    });
    log.info("enrollment_created", { workflow: wf.id, contact: contact.id });
    summary.enrolled++;
  }

  private exitEnrollment(wf: Workflow, enrollmentId: string, contactId: string, reason: string, now: number): void {
    this.db.tx(() => {
      this.db.run(
        "UPDATE enrollments SET status='exited', exit_reason=?, exited_at=?, updated_at=? WHERE id=?",
        reason,
        now,
        now,
        enrollmentId,
      );
      this.db.run(
        "UPDATE scheduled_steps SET status='canceled', updated_at=? WHERE enrollment_id=? AND status='pending'",
        now,
        enrollmentId,
      );
    });
    this.event("enrollment_exited", "info", {
      workflow_id: wf.id,
      hubspot_contact_id: contactId,
      enrollment_id: enrollmentId,
      message: reason,
    });
    log.info("enrollment_exited", { workflow: wf.id, contact: contactId, reason });
  }

  /** Earliest due pending step per active enrollment — one per enrollment per tick. */
  private dueSteps(wf: Workflow, now: number): StepRow[] {
    const rows = this.db.all<StepRow>(
      `SELECT s.* FROM scheduled_steps s
       JOIN enrollments e ON e.id = s.enrollment_id
       WHERE s.workflow_id = ? AND s.status = 'pending' AND s.due_at <= ? AND e.status = 'active'
       ORDER BY s.enrollment_id, s.due_at ASC`,
      wf.id,
      now,
    );
    const seen = new Set<string>();
    return rows.filter((r) => (seen.has(r.enrollment_id) ? false : seen.add(r.enrollment_id)));
  }

  private async sendStep(
    wf: Workflow,
    step: StepRow,
    opts: { live: boolean; now: number },
    summary: TickSummary,
  ): Promise<void> {
    const now = opts.now;
    const idempotencyKey = `${step.hubspot_contact_id}:${wf.id}:${step.step_id}`;

    // Idempotency guard: re-read status; only a pending step may proceed.
    const fresh = this.db.get<{ status: string }>("SELECT status FROM scheduled_steps WHERE id = ?", step.id);
    if (!fresh || fresh.status !== "pending") {
      log.debug("step_not_pending", { step: step.id, status: fresh?.status });
      return;
    }

    const skip = (reason: string, terminal: boolean, suppressed = false) => {
      if (terminal) {
        this.db.run(
          "UPDATE scheduled_steps SET status='skipped', skip_reason=?, skipped_at=?, updated_at=? WHERE id=?",
          reason,
          now,
          now,
          step.id,
        );
      }
      this.recordAttempt(wf, step, idempotencyKey, suppressed ? "suppressed" : "skipped", reason, null, "(skipped)");
      this.event("send_skipped", "info", {
        workflow_id: wf.id,
        hubspot_contact_id: step.hubspot_contact_id,
        enrollment_id: step.enrollment_id,
        scheduled_step_id: step.id,
        message: reason,
      });
      log.info("send_skipped", { workflow: wf.id, contact: step.hubspot_contact_id, step: step.step_id, reason });
      summary.skipped++;
    };

    // Re-load fresh contact for the last-minute checks.
    let contact: NormalizedContact | null;
    try {
      contact = await this.source.get(step.hubspot_contact_id, wf as never);
    } catch (e) {
      return this.failStep(wf, step, "source_error", (e as Error).message, now, summary);
    }
    if (!contact) return skip("contact_not_found", false); // transient: leave pending

    // Match still true? If not, the sequence's reason to exist is gone -> exit.
    if (!evaluate(wf.match, contact.properties, now).matched) {
      skip("match_false", true);
      if (wf.exit.when_match_becomes_false) {
        this.exitEnrollment(wf, step.enrollment_id, contact.id, "match_became_false", now);
        summary.exited++;
      }
      return;
    }

    // Consent / sendability (fail closed).
    if (!contact.email) return skip("missing_email", true);
    if (!contact.consent.determined) return skip("consent_undetermined", false); // transient
    if (!contact.consent.sendable) return skip(`consent_${contact.consent.reason ?? "unsendable"}`, true, true);

    // Recipient allowlist (sandbox / pilot guardrail).
    if (!allowlisted(contact.email, wf.safety.recipient_allowlist)) {
      return skip("not_allowlisted", true);
    }

    // Render (missing variables fail closed).
    let rendered;
    try {
      rendered = renderTemplate(this.config.templatesDir, step.template_key, templateContext(contact));
    } catch (e) {
      return skip(`template_error:${(e as Error).message}`, true);
    }

    const effectiveDryRun = !opts.live || this.config.forceDryRun || wf.safety.dry_run;
    if (effectiveDryRun) {
      this.event("send_skipped", "info", {
        workflow_id: wf.id,
        hubspot_contact_id: contact.id,
        scheduled_step_id: step.id,
        message: "dry_run",
        metadata: { subject: rendered.subject, to: maskEmail(contact.email) },
      });
      log.info("would_send", {
        workflow: wf.id,
        contact: contact.id,
        step: step.step_id,
        to: maskEmail(contact.email),
        subject: rendered.subject,
      });
      summary.wouldSend++;
      return; // leave the step pending so a real --live run can deliver it
    }

    // Real send.
    this.db.run("UPDATE scheduled_steps SET status='sending', attempt_count=attempt_count+1, updated_at=? WHERE id=?", now, step.id);
    try {
      const result = await this.mailer.send({
        to: contact.email,
        from: wf.from ?? this.config.from,
        replyTo: wf.reply_to ?? this.config.replyTo,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey,
        metadata: { workflow: wf.id, step: step.step_id, contact: contact.id },
      });
      this.db.run(
        "UPDATE scheduled_steps SET status='sent', sent_at=?, template_hash=?, updated_at=? WHERE id=?",
        now,
        rendered.templateHash,
        now,
        step.id,
      );
      this.recordAttempt(wf, step, idempotencyKey, "sent", null, result.providerMessageId ?? null, maskEmail(contact.email), rendered.templateHash);
      this.event("send_sent", "info", {
        workflow_id: wf.id,
        workflow_version: wf.version,
        hubspot_contact_id: contact.id,
        enrollment_id: step.enrollment_id,
        scheduled_step_id: step.id,
        message: rendered.subject,
        metadata: { providerMessageId: result.providerMessageId },
      });
      log.info("send_sent", { workflow: wf.id, contact: contact.id, step: step.step_id, to: maskEmail(contact.email) });
      summary.sent++;
    } catch (e) {
      this.failStep(wf, step, "delivery_error", (e as Error).message, now, summary);
    }
  }

  private failStep(wf: Workflow, step: StepRow, code: string, message: string, now: number, summary: TickSummary): void {
    // Bounded retry with backoff; give up after 4 attempts -> dead_lettered.
    const attempt = step.attempt_count + 1;
    const dead = attempt >= 4;
    const backoff = Math.min(60_000 * 2 ** (attempt - 1), 3_600_000);
    this.db.run(
      `UPDATE scheduled_steps SET status=?, attempt_count=?, next_attempt_at=?, last_error_code=?, last_error_message=?, updated_at=? WHERE id=?`,
      dead ? "dead_lettered" : "pending",
      attempt,
      dead ? null : now + backoff,
      code,
      message.slice(0, 500),
      now,
      step.id,
    );
    this.recordAttempt(wf, step, `${step.hubspot_contact_id}:${wf.id}:${step.step_id}`, "failed", `${code}:${message}`.slice(0, 500), null, "(error)");
    this.event(dead ? "dlq_received" : "send_failed", dead ? "error" : "warn", {
      workflow_id: wf.id,
      hubspot_contact_id: step.hubspot_contact_id,
      scheduled_step_id: step.id,
      message: `${code}: ${message}`,
      metadata: { attempt },
    });
    log.error(dead ? "dead_lettered" : "send_failed", { workflow: wf.id, step: step.step_id, code, attempt });
    summary.failed++;
  }

  private recordAttempt(
    wf: Workflow,
    step: StepRow,
    idempotencyKey: string,
    status: string,
    error: string | null,
    providerMessageId: string | null,
    recipientMasked: string,
    templateHash = "n/a",
  ): void {
    this.db.run(
      `INSERT INTO send_attempts
        (id, scheduled_step_id, enrollment_id, workflow_id, workflow_version, hubspot_contact_id, step_id,
         sender, provider_message_id, recipient_email_masked, template_key, template_hash, idempotency_key,
         status, error_code, error_message, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(),
      step.id,
      step.enrollment_id,
      wf.id,
      wf.version,
      step.hubspot_contact_id,
      step.step_id,
      this.config.delivery,
      providerMessageId,
      recipientMasked,
      step.template_key,
      templateHash,
      idempotencyKey,
      status,
      error ? error.slice(0, 200) : null,
      error,
      Date.now(),
    );
  }

  private completeEnrollments(wf: Workflow, now: number, summary: TickSummary): void {
    if (!wf.exit.when_sequence_completes) return;
    const active = this.db.all<{ id: string; hubspot_contact_id: string }>(
      "SELECT id, hubspot_contact_id FROM enrollments WHERE workflow_id = ? AND status = 'active'",
      wf.id,
    );
    for (const e of active) {
      const pending = this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM scheduled_steps WHERE enrollment_id = ? AND status IN ('pending','queued','sending')",
        e.id,
      );
      if (pending && pending.n === 0) {
        this.db.run("UPDATE enrollments SET status='completed', updated_at=? WHERE id=?", now, e.id);
        this.event("enrollment_completed", "info", {
          workflow_id: wf.id,
          hubspot_contact_id: e.hubspot_contact_id,
          enrollment_id: e.id,
        });
      }
    }
  }
}

// ---- helpers (exported for tests/CLI) ------------------------------------
export function allowlisted(email: string, patterns?: string[]): boolean {
  if (patterns === undefined) return true; // no list configured -> allow all
  return patterns.some((p) => {
    const rx = new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i");
    return rx.test(email);
  });
}

/** Build the Mustache context from a normalized contact (no raw payloads). */
export function templateContext(contact: NormalizedContact): Record<string, unknown> {
  return { ...contact.properties, contact_id: contact.id, email: contact.email };
}
