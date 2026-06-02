import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration, parseTimestamp } from "../src/duration";
import { evaluate } from "../src/rules";
import { allowlisted } from "../src/engine";

test("parseDuration handles h and d", () => {
  assert.equal(parseDuration("48h"), 48 * 3600_000);
  assert.equal(parseDuration("3d"), 3 * 86400_000);
  assert.throws(() => parseDuration("3w"));
});

test("parseTimestamp fails closed on garbage", () => {
  assert.equal(parseTimestamp("not-a-date"), null);
  assert.equal(parseTimestamp(""), null);
  assert.ok(parseTimestamp("2026-01-01T00:00:00Z")! > 0);
  assert.equal(parseTimestamp("1735689600000"), 1735689600000);
});

test("rule: absent account_id with present email matches (all)", () => {
  const r = evaluate(
    { mode: "all", conditions: [{ field: "email", op: "present" }, { field: "account_id", op: "absent" }] },
    { email: "a@b.com", account_id: null },
    Date.now(),
  );
  assert.equal(r.matched, true);
});

test("rule: present account_id breaks the match", () => {
  const r = evaluate(
    { mode: "all", conditions: [{ field: "email", op: "present" }, { field: "account_id", op: "absent" }] },
    { email: "a@b.com", account_id: "acct_1" },
    Date.now(),
  );
  assert.equal(r.matched, false);
});

test("rule: timestamp_older_than is true for old createdate", () => {
  const old = new Date(Date.now() - 50 * 3600_000).toISOString();
  const r = evaluate(
    { mode: "all", conditions: [{ field: "createdate", op: "timestamp_older_than", value: "48h" }] },
    { createdate: old },
    Date.now(),
  );
  assert.equal(r.matched, true);
});

test("allowlist: glob matching and undefined = allow all", () => {
  assert.equal(allowlisted("x@example.com", ["*@example.com"]), true);
  assert.equal(allowlisted("x@gmail.com", ["*@example.com"]), false);
  assert.equal(allowlisted("x@gmail.com", undefined), true);
  assert.equal(allowlisted("x@gmail.com", []), false);
});
