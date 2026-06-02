/**
 * Schema. Single-tenant by design — no account/user/tenant columns (spec).
 * Idempotency is enforced by the DB: a contact can have at most one row per
 * (workflow_id, hubspot_contact_id, step_id).
 */
export const MIGRATIONS: Array<{ name: string; sql: string }> = [
  {
    name: "0001_initial",
    sql: `
    CREATE TABLE workflow_versions (
      id              TEXT PRIMARY KEY,            -- "<workflow_id>:v<version>"
      workflow_id     TEXT NOT NULL,
      version         INTEGER NOT NULL,
      definition_hash TEXT NOT NULL,
      enabled         INTEGER NOT NULL,
      definition_json TEXT,
      created_at      INTEGER NOT NULL,
      UNIQUE (workflow_id, version)
    );

    CREATE TABLE enrollments (
      id                  TEXT PRIMARY KEY,
      workflow_id         TEXT NOT NULL,
      workflow_version    INTEGER NOT NULL,
      hubspot_contact_id  TEXT NOT NULL,
      anchor_field        TEXT NOT NULL,
      anchor_at           INTEGER NOT NULL,
      status              TEXT NOT NULL,           -- active|completed|exited|suppressed|failed
      first_matched_at    INTEGER NOT NULL,
      last_evaluated_at   INTEGER,
      exited_at           INTEGER,
      exit_reason         TEXT,
      match_snapshot_json TEXT,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      UNIQUE (workflow_id, hubspot_contact_id)
    );

    CREATE TABLE scheduled_steps (
      id                 TEXT PRIMARY KEY,
      enrollment_id      TEXT NOT NULL,
      workflow_id        TEXT NOT NULL,
      workflow_version   INTEGER NOT NULL,
      hubspot_contact_id TEXT NOT NULL,
      step_id            TEXT NOT NULL,
      template_key       TEXT NOT NULL,
      template_hash      TEXT,
      due_at             INTEGER NOT NULL,
      status             TEXT NOT NULL,            -- pending|queued|sending|sent|skipped|canceled|failed|dead_lettered
      queued_at          INTEGER,
      sent_at            INTEGER,
      skipped_at         INTEGER,
      skip_reason        TEXT,
      attempt_count      INTEGER NOT NULL DEFAULT 0,
      next_attempt_at    INTEGER,
      last_error_code    TEXT,
      last_error_message TEXT,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL,
      UNIQUE (enrollment_id, step_id),
      UNIQUE (workflow_id, hubspot_contact_id, step_id)
    );

    CREATE TABLE send_attempts (
      id                   TEXT PRIMARY KEY,
      scheduled_step_id    TEXT NOT NULL,
      enrollment_id        TEXT NOT NULL,
      workflow_id          TEXT NOT NULL,
      workflow_version     INTEGER NOT NULL,
      hubspot_contact_id   TEXT NOT NULL,
      step_id              TEXT NOT NULL,
      sender               TEXT NOT NULL,
      provider_message_id  TEXT,
      recipient_email_masked TEXT,
      template_key         TEXT NOT NULL,
      template_hash        TEXT NOT NULL,
      idempotency_key      TEXT NOT NULL,
      status               TEXT NOT NULL,          -- attempted|sent|failed|skipped|suppressed
      error_code           TEXT,
      error_message        TEXT,
      created_at           INTEGER NOT NULL
    );

    CREATE TABLE workflow_events (
      id                 TEXT PRIMARY KEY,
      workflow_id        TEXT,
      workflow_version   INTEGER,
      hubspot_contact_id TEXT,
      enrollment_id      TEXT,
      scheduled_step_id  TEXT,
      event_type         TEXT NOT NULL,
      severity           TEXT NOT NULL,            -- debug|info|warn|error
      message            TEXT,
      metadata_json      TEXT,
      created_at         INTEGER NOT NULL
    );

    CREATE INDEX idx_steps_due ON scheduled_steps (status, due_at);
    CREATE INDEX idx_events_contact ON workflow_events (hubspot_contact_id, created_at);
    `,
  },
];
