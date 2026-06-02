# nudnik

A tiny, local, **rules-based transactional email engine**. It reads contacts
and consent from HubSpot, decides who to email based on Git-versioned workflow
rules, and sends through **your own SMTP** — so you can run lifecycle/follow-up
emails on the cheapest HubSpot plan instead of paying for the workflow tier.

> A *nudnik* (נודניק) is someone who keeps pestering you with follow-ups.
> That's the job.

It runs as a plain Node process backed by a single SQLite file. No Cloudflare,
no queues to operate, no marketing-automation platform.

## What it does

Define a workflow in YAML:

> When a contact has an email but **no `account_id`**, email them 48h after
> signup, then again at 72h. Stop the moment `account_id` appears, they
> unsubscribe, or the sequence finishes.

`nudnik tick` runs one cycle: scan contacts → enroll first-matchers → send the
next due step (re-checking consent + rules at the last second) → exit/complete.
Run it on cron (or `nudnik run`) and that's the whole engine.

### Guarantees it keeps

- **At most one successful send** per contact × workflow × step (DB-enforced).
- **Fail closed**: missing email, undetermined consent, an unparseable
  timestamp, or a missing template variable all *skip the send* — never a
  half-baked email.
- **Guardrails before sends**: per-workflow `dry_run`, recipient allowlist,
  `created_after` rollout cutoff, and a global kill switch.
- **Full audit trail** in SQLite: every enrollment, step, send attempt, and
  material event, with PII masked.

## Quickstart (zero credentials)

```bash
npm install
npm run migrate           # create the SQLite schema
./bin/nudnik workflows    # list workflows + validation status
./bin/nudnik tick         # dry-run: shows would-enroll / would-send / would-skip
./bin/nudnik tick --live  # actually "send" (default delivery just prints to stdout)
```

Out of the box the contact source is **fixtures** (`fixtures/contacts.yml`) and
delivery is **log** (prints the email), so the full pipeline runs with nothing
to configure. Fixture `createdate`s use relative tokens like `now-5d` so steps
are due immediately — you see real sends on the first tick instead of waiting
48 hours.

Inspect what happened:

```bash
./bin/nudnik inspect --contact 1001     # enrollment + steps + send history
./bin/nudnik eval --contact 1002        # why a contact does/doesn't match
./bin/nudnik preview --template no-account-id-after-48h --contact 1001
```

## How the original Cloudflare spec maps to this

This is a deliberately simplified take on a Cloudflare-Worker spec. The engine
logic is identical; only the substrate changed:

| Original spec | nudnik |
|---|---|
| Cloudflare Worker | a Node process + `nudnik tick` |
| D1 | **SQLite** (`node:sqlite`, built in — nothing to install) |
| Queues + DLQ | SQLite rows + `attempt_count` / `next_attempt_at` backoff |
| Cron Triggers | system cron, or `nudnik run --interval` |
| Cloudflare Email Service | SMTP (`nodemailer`), or `log`/`file` for dev |
| Drizzle migrations | raw SQL migrations in `src/db/migrate.ts` |
| HubSpot (contacts + consent) | **kept** — plus a fixture source for local dev |

Everything else from the spec survives: YAML workflows, Mustache templates, the
six operators, top-level AND/OR only, enroll-on-match, anchor+delay scheduling,
fail-closed consent, idempotency, dry-run, allowlist, cutoff, kill switch.

## Going live

Copy `.env.example` to `.env` and set:

```bash
NUDNIK_SOURCE=hubspot
HUBSPOT_TOKEN=pat-...                 # HubSpot private app token
HUBSPOT_SUBSCRIPTION_ID=...           # transactional subscription id (optional)

NUDNIK_DELIVERY=smtp
SMTP_HOST=smtp.postmarkapp.com        # or SES, Mailgun, Gmail, ...
SMTP_PORT=587
SMTP_USER=...
SMTP_PASS=...
NUDNIK_FROM="Your Co <hello@yourco.com>"
```

Then enable a workflow safely:

1. Keep `safety.dry_run: true` and run `nudnik tick --live`. Even with `--live`,
   a `dry_run: true` workflow only *reports* — review the would-send list.
2. Keep `recipient_allowlist` narrow (your own domain) for the first pilot.
3. Set `safety.created_after` so you never enroll old contacts retroactively.
4. Flip `dry_run: false` only when the dry-run output looks right.
5. Schedule it: `*/15 * * * * cd /path/to/nudnik && ./bin/nudnik tick --live`.

Kill switch at any time: `NUDNIK_KILL_SWITCH=1` (env) stops all sends.

### Confirm against your HubSpot before production

- Internal property name for `account_id`.
- Whether `createdate` is the right anchor or a more precise signup timestamp.
- The subscription id governing these transactional emails.
- Which suppression/bounce/do-not-contact signals must block sends.

## Workflows & templates

A workflow (`workflows/*.yml`) is validated with Zod on every load. Operators:
`present`, `absent`, `equals`, `not_equals`, `timestamp_older_than`,
`timestamp_newer_than`. Combine with a single top-level `all` (AND) or `any`
(OR) — no nesting, by design.

Each step's `template` resolves to Mustache files in `templates/`:

```
<key>.subject.mustache   (required)
<key>.html.mustache      (at least one body required)
<key>.text.mustache
```

Template context is the normalized contact properties (e.g. `{{firstname}}`).
A referenced variable that's missing/empty blocks the send.

## Commands

| Command | What it does |
|---|---|
| `nudnik migrate` | Create/upgrade the SQLite schema |
| `nudnik workflows` | List workflows + validation status |
| `nudnik tick [--live] [--workflow ID]` | One full cycle (dry-run unless `--live`) |
| `nudnik run [--interval SECONDS] [--live]` | Loop `tick` (cron alternative) |
| `nudnik eval --contact ID [--workflow ID]` | Explain a contact's match, no side effects |
| `nudnik preview --template KEY --contact ID` | Render a template to stdout |
| `nudnik inspect --contact ID` | Enrollment + steps + send history |

## Project layout

```
workflows/      Git-versioned workflow rules (YAML)
templates/      Mustache subject/html/text per step
fixtures/       Local fake HubSpot contacts (dev source)
src/
  cli.ts        command-line entrypoint
  engine.ts     evaluate -> enroll -> schedule -> send -> exit/complete
  rules.ts      flat AND/OR evaluator, six operators (fail-closed)
  workflow.ts   Zod-validated loader + content hashing
  templates.ts  strict Mustache rendering
  mailer.ts     log | file | smtp delivery
  hubspot/      contact source: fixtureClient + hubspotClient (+ types)
  db/           node:sqlite wrapper + schema migrations
test/           unit tests (node:test)
```

## Not built (on purpose)

Multi-tenant/users/roles, a visual workflow builder, an admin CRUD UI, a local
unsubscribe center (HubSpot stays the consent source of truth), provider
adapter frameworks, nested boolean rules, and sending *through* HubSpot. Keep it
small.

## License

MIT.
