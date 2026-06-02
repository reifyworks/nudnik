/**
 * Workflow loading + validation. Workflows are Git-backed YAML and validated
 * with Zod before anything runs. A workflow's `version` + a content hash form
 * the audit identity recorded in workflow_versions.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parseDuration } from "./duration";

const OPERATORS = [
  "present",
  "absent",
  "equals",
  "not_equals",
  "timestamp_older_than",
  "timestamp_newer_than",
] as const;

const conditionSchema = z
  .object({
    field: z.string().min(1),
    op: z.enum(OPERATORS),
    value: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    const needsValue = ["equals", "not_equals", "timestamp_older_than", "timestamp_newer_than"];
    if (needsValue.includes(c.op) && (c.value === undefined || c.value === "")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `operator "${c.op}" requires a value` });
    }
    if ((c.op === "timestamp_older_than" || c.op === "timestamp_newer_than") && c.value) {
      try {
        parseDuration(c.value);
      } catch (e) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      }
    }
  });

const stepSchema = z.object({
  id: z.string().min(1),
  delay: z.string().superRefine((d, ctx) => {
    try {
      parseDuration(d);
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
    }
  }),
  template: z.string().min(1),
});

const workflowSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  enabled: z.boolean(),
  description: z.string().optional(),
  safety: z
    .object({
      dry_run: z.boolean().default(true),
      created_after: z.string().datetime().optional(),
      recipient_allowlist: z.array(z.string()).optional(),
    })
    .default({ dry_run: true }),
  hubspot: z
    .object({
      audience: z.string().default("contacts"),
      required_properties: z.array(z.string()).default([]),
    })
    .default({ audience: "contacts", required_properties: [] }),
  anchor: z.object({ field: z.string().min(1) }),
  match: z.object({
    mode: z.enum(["all", "any"]),
    conditions: z.array(conditionSchema).min(1),
  }),
  steps: z.array(stepSchema).min(1),
  exit: z
    .object({
      when_match_becomes_false: z.boolean().default(true),
      when_sequence_completes: z.boolean().default(true),
    })
    .default({ when_match_becomes_false: true, when_sequence_completes: true }),
  consent: z
    .object({
      source: z.literal("hubspot").default("hubspot"),
      email_type: z.string().optional(),
    })
    .default({ source: "hubspot" }),
  from: z.string().optional(),
  reply_to: z.string().optional(),
});

export type Workflow = z.infer<typeof workflowSchema> & { definitionHash: string };

function hashDefinition(raw: unknown): string {
  return createHash("sha256").update(JSON.stringify(raw)).digest("hex").slice(0, 16);
}

export function loadWorkflowFile(path: string): Workflow {
  const raw = parseYaml(readFileSync(path, "utf8"));
  const parsed = workflowSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`Invalid workflow ${path}:\n${issues}`);
  }
  // Reject duplicate step ids.
  const stepIds = parsed.data.steps.map((s) => s.id);
  if (new Set(stepIds).size !== stepIds.length) {
    throw new Error(`Invalid workflow ${path}: duplicate step ids in ${JSON.stringify(stepIds)}`);
  }
  return { ...parsed.data, definitionHash: hashDefinition(parsed.data) };
}

export function loadWorkflows(dir: string): Workflow[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
  const workflows = files.map((f) => loadWorkflowFile(join(dir, f)));
  // Reject duplicate workflow ids across files.
  const ids = workflows.map((w) => w.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error(`Duplicate workflow ids across ${dir}: ${JSON.stringify(ids)}`);
  }
  return workflows;
}
