/**
 * Flat rule evaluator. Top-level AND (`all`) or OR (`any`) only — no nesting,
 * by design (see spec non-goals). Six operators, all fail-closed on ambiguity.
 */
import { parseDuration, parseTimestamp } from "./duration";

export type Operator =
  | "present"
  | "absent"
  | "equals"
  | "not_equals"
  | "timestamp_older_than"
  | "timestamp_newer_than";

export interface Condition {
  field: string;
  op: Operator;
  value?: string;
}

export interface MatchSpec {
  mode: "all" | "any";
  conditions: Condition[];
}

export type EvalContext = Record<string, string | null | undefined>;

export interface ConditionResult {
  field: string;
  op: Operator;
  value?: string;
  passed: boolean;
  reason?: string; // why it failed/short-circuited (for debug/audit)
}

export interface MatchResult {
  matched: boolean;
  mode: "all" | "any";
  conditions: ConditionResult[];
}

function isPresent(v: string | null | undefined): boolean {
  return v !== null && v !== undefined && String(v).trim() !== "";
}

function evalCondition(cond: Condition, ctx: EvalContext, now: number): ConditionResult {
  const raw = ctx[cond.field];
  const base = { field: cond.field, op: cond.op, value: cond.value };

  switch (cond.op) {
    case "present":
      return { ...base, passed: isPresent(raw) };
    case "absent":
      return { ...base, passed: !isPresent(raw) };
    case "equals":
      return { ...base, passed: isPresent(raw) && String(raw).trim() === String(cond.value).trim() };
    case "not_equals":
      // Absent value is considered "not equal" to any concrete expected value.
      return { ...base, passed: !isPresent(raw) || String(raw).trim() !== String(cond.value).trim() };
    case "timestamp_older_than":
    case "timestamp_newer_than": {
      const ts = parseTimestamp(raw);
      if (ts === null) {
        // Fail closed: an unparseable timestamp never satisfies a time predicate.
        return { ...base, passed: false, reason: "unparseable_timestamp" };
      }
      let durMs: number;
      try {
        durMs = parseDuration(String(cond.value));
      } catch {
        return { ...base, passed: false, reason: "invalid_duration" };
      }
      const age = now - ts;
      const passed = cond.op === "timestamp_older_than" ? age > durMs : age < durMs;
      return { ...base, passed };
    }
    default:
      return { ...base, passed: false, reason: "unknown_operator" };
  }
}

export function evaluate(spec: MatchSpec, ctx: EvalContext, now: number): MatchResult {
  const conditions = spec.conditions.map((c) => evalCondition(c, ctx, now));
  const matched =
    spec.mode === "all"
      ? conditions.every((c) => c.passed)
      : conditions.some((c) => c.passed);
  return { matched, mode: spec.mode, conditions };
}
