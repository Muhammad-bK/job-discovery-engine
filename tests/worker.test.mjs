import test from "node:test";
import assert from "node:assert/strict";

import worker, { normalizeInterval } from "../worker/src/index.js";

const env = { ADMIN_TOKEN: "test-admin-token", DEFAULT_INTERVAL_MINUTES: "60" };

test("scheduler interval accepts one minute through one day only", () => {
  assert.equal(normalizeInterval(1), 1);
  assert.equal(normalizeInterval(60), 60);
  assert.equal(normalizeInterval(1440), 1440);
  assert.throws(() => normalizeInterval(0), /intervalMinutes/);
  assert.throws(() => normalizeInterval(1441), /intervalMinutes/);
  assert.throws(() => normalizeInterval(1.5), /intervalMinutes/);
  assert.throws(() => normalizeInterval("soon"), /intervalMinutes/);
});

test("CORS preflight and health endpoints work without auth", async () => {
  const preflight = await worker.fetch(new Request("https://scheduler.test/api/state", { method: "OPTIONS" }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  const health = await worker.fetch(new Request("https://scheduler.test/api/health"), env);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
});

test("auth check accepts the configured admin token without needing D1", async () => {
  const rejected = await worker.fetch(new Request("https://scheduler.test/api/auth/check", {
    method: "POST",
    headers: { authorization: "Bearer wrong" },
  }), env);
  assert.equal(rejected.status, 401);
  const accepted = await worker.fetch(new Request("https://scheduler.test/api/auth/check", {
    method: "POST",
    headers: { authorization: "Bearer test-admin-token" },
  }), env);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).ok, true);
});

test("write endpoints require the admin token before touching D1", async () => {
  const schedule = await worker.fetch(new Request("https://scheduler.test/api/schedule", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ intervalMinutes: 15 }),
  }), env);
  assert.equal(schedule.status, 401);
  assert.equal((await schedule.json()).code, "unauthorized");

  const run = await worker.fetch(new Request("https://scheduler.test/api/run", { method: "POST" }), env);
  assert.equal(run.status, 401);

  const status = await worker.fetch(new Request("https://scheduler.test/api/jobs/abc/status", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "saved" }),
  }), env);
  assert.equal(status.status, 401);
});

test("write endpoints report a clear error when no admin token is configured", async () => {
  const response = await worker.fetch(new Request("https://scheduler.test/api/schedule", {
    method: "PUT",
    headers: { authorization: "Bearer anything", "content-type": "application/json" },
    body: JSON.stringify({ intervalMinutes: 15 }),
  }), {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "admin_token_missing");
});

test("unknown API routes return a JSON 404", async () => {
  const response = await worker.fetch(new Request("https://scheduler.test/api/nope"), env);
  assert.equal(response.status, 404);
  const payload = await response.json();
  assert.equal(payload.code, "not_found");
});
