const MIN_INTERVAL_MINUTES = 1;
const MAX_INTERVAL_MINUTES = 24 * 60;
const DEFAULT_INTERVAL_MINUTES = 60;
const ALLOWED_STATUSES = new Set(["seen", "saved", "applied", "ignored"]);
const MAX_JOB_KEY_LENGTH = 300;
const DEFAULT_GITHUB_API = "https://api.github.com";
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, PUT, POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-max-age": "86400",
  "x-content-type-options": "nosniff",
};

export class ApiError extends Error {
  constructor(status, message, code = "request_error") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export function normalizeInterval(value) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < MIN_INTERVAL_MINUTES || numeric > MAX_INTERVAL_MINUTES) {
    throw new ApiError(400, `intervalMinutes must be an integer from ${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES}`, "invalid_interval");
  }
  return numeric;
}

function normalizeStatus(value) {
  const status = String(value ?? "").trim().toLowerCase();
  if (!ALLOWED_STATUSES.has(status)) {
    throw new ApiError(400, "status must be one of: seen, saved, applied, ignored", "invalid_status");
  }
  return status;
}

function nowIso(now = new Date()) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), { status, headers: JSON_HEADERS });
}

function errorResponse(error) {
  if (error instanceof ApiError) {
    return jsonResponse({ ok: false, error: error.message, code: error.code }, error.status);
  }
  console.error("Job Radar scheduler error", error);
  return jsonResponse({ ok: false, error: "Internal scheduler error", code: "internal_error" }, 500);
}

function constantTimeEqual(left, right) {
  const a = String(left ?? "");
  const b = String(right ?? "");
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function adminAuthorized(request, env) {
  if (!env.ADMIN_TOKEN) {
    return false;
  }
  const expected = `Bearer ${env.ADMIN_TOKEN}`;
  return constantTimeEqual(request.headers.get("authorization") ?? "", expected);
}

function authorize(request, env) {
  if (!env.ADMIN_TOKEN) {
    throw new ApiError(503, "ADMIN_TOKEN is not configured on the scheduler", "admin_token_missing");
  }
  if (!adminAuthorized(request, env)) {
    throw new ApiError(401, "A valid admin token is required to change scheduler settings or job states", "unauthorized");
  }
}

async function readJson(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, "Request body must be valid JSON", "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Request body must be a JSON object", "invalid_json");
  }
  return body;
}

async function readSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row?.value ?? null;
}

async function writeSetting(env, key, value, now = new Date()) {
  const timestamp = nowIso(now);
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).bind(key, String(value), timestamp).run();
}

async function clearSetting(env, key) {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

async function getIntervalMinutes(env) {
  const stored = Number(await readSetting(env, "interval_minutes"));
  if (Number.isInteger(stored) && stored >= MIN_INTERVAL_MINUTES && stored <= MAX_INTERVAL_MINUTES) {
    return stored;
  }
  const fallback = Number(env.DEFAULT_INTERVAL_MINUTES ?? DEFAULT_INTERVAL_MINUTES);
  return Number.isInteger(fallback) && fallback >= MIN_INTERVAL_MINUTES && fallback <= MAX_INTERVAL_MINUTES
    ? fallback
    : DEFAULT_INTERVAL_MINUTES;
}

function terminal(status, conclusion) {
  return status === "completed"
    || ["dispatch_failed", "dispatch_timeout"].includes(status)
    || Boolean(conclusion);
}

async function getRun(env, id) {
  return env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first();
}

async function updateRun(env, id, fields, now = new Date()) {
  const allowed = [
    "github_run_id",
    "status",
    "conclusion",
    "started_at",
    "completed_at",
    "html_url",
    "fetched",
    "new_count",
    "live_count",
    "stale_count",
    "unverified_count",
    "published_count",
    "data_generated_at",
    "commit_sha",
    "error",
  ];
  const entries = Object.entries(fields).filter(([key, value]) => allowed.includes(key) && value !== undefined);
  if (!entries.length) return;
  const assignments = entries.map(([key]) => `${key} = ?`).join(", ");
  const values = entries.map(([, value]) => value);
  await env.DB.prepare(`UPDATE runs SET ${assignments}, updated_at = ? WHERE id = ?`)
    .bind(...values, nowIso(now), id)
    .run();
}

async function listRuns(env, limit = 12) {
  const result = await env.DB.prepare(
    "SELECT * FROM runs ORDER BY id DESC LIMIT ?",
  ).bind(limit).all();
  return result.results ?? [];
}

async function listJobStatuses(env) {
  const result = await env.DB.prepare("SELECT job_key, status, updated_at FROM job_status").all();
  return Object.fromEntries((result.results ?? []).map((row) => [
    row.job_key,
    { status: row.status, updatedAt: row.updated_at },
  ]));
}

function requireGithub(env) {
  if (!env.GITHUB_TOKEN) {
    throw new ApiError(503, "GITHUB_TOKEN is not configured on the scheduler", "github_token_missing");
  }
}

async function githubRequest(env, path, options = {}) {
  requireGithub(env);
  const apiBase = String(env.GITHUB_API_BASE || DEFAULT_GITHUB_API).replace(/\/+$/, "");
  const response = await fetch(`${apiBase}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "job-radar-scheduler",
      ...(options.headers ?? {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (response.status === 204) return null;
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`GitHub API returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  return response.json();
}

export async function fetchLatestSummary(env) {
  const ref = env.GITHUB_REF || "main";
  const rawBase = String(env.GITHUB_RAW_BASE
    || `https://raw.githubusercontent.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/${ref}`).replace(/\/+$/, "");
  let commitSha = null;
  try {
    const commit = await githubRequest(env, `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/commits/${encodeURIComponent(ref)}`);
    commitSha = commit?.sha ?? null;
  } catch (error) {
    console.error("Could not resolve latest commit for run summary", error);
  }
  const rawUrl = commitSha && rawBase.endsWith(`/${ref}`)
    ? `${rawBase.slice(0, -ref.length)}${commitSha}/public/data/jobs.json`
    : `${rawBase}/public/data/jobs.json`;
  try {
    const response = await fetch(`${rawUrl}?at=${Date.now()}`, {
      headers: { "User-Agent": "job-radar-scheduler", Accept: "application/json" },
    });
    if (!response.ok) {
      console.error("Latest jobs summary request failed", response.status, response.url);
      return null;
    }
    const data = await response.json();
    if (!data?.generatedAt) {
      console.error("Latest jobs summary has no generatedAt", rawUrl);
      return null;
    }
    return {
      generatedAt: data.generatedAt,
      fetched: Number(data.stats?.rawRowsScanned ?? 0),
      newCount: Number(data.stats?.newLiveSinceLastRun ?? 0),
      liveCount: Number(data.stats?.verifiedLive ?? 0),
      staleCount: Number(data.stats?.staleRemoved ?? 0),
      unverifiedCount: Number(data.stats?.unverified ?? 0),
      publishedCount: Number(data.stats?.published ?? 0),
    };
  } catch (error) {
    console.error("Could not read latest jobs summary", error);
    return null;
  }
}

async function reconcileActiveRun(env, now = new Date()) {
  const activeId = await readSetting(env, "active_run_id");
  if (!activeId) return null;
  let run = await getRun(env, Number(activeId));
  if (!run) {
    await clearSetting(env, "active_run_id");
    return null;
  }
  if (terminal(run.status, run.conclusion)) {
    await clearSetting(env, "active_run_id");
    return null;
  }

  let githubRunId = run.github_run_id;
  if (!githubRunId) {
    try {
      const workflowRuns = await githubRequest(
        env,
        `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW}/runs?event=workflow_dispatch&branch=${encodeURIComponent(env.GITHUB_REF)}&per_page=15`,
      );
      const tracked = await env.DB.prepare("SELECT github_run_id FROM runs WHERE github_run_id IS NOT NULL").all();
      const trackedIds = new Set((tracked.results ?? []).map((row) => String(row.github_run_id)));
      const dispatchedAt = new Date(run.dispatched_at).getTime();
      const candidate = (workflowRuns.workflow_runs ?? []).find((item) => (
        !trackedIds.has(String(item.id))
        && new Date(item.created_at).getTime() >= dispatchedAt - 5 * 60 * 1000
      ));
      if (candidate) {
        githubRunId = candidate.id;
        await updateRun(env, run.id, {
          github_run_id: githubRunId,
          status: candidate.status,
          conclusion: candidate.conclusion,
          started_at: candidate.run_started_at ?? null,
          completed_at: candidate.status === "completed" ? (candidate.updated_at ?? nowIso(now)) : null,
          html_url: candidate.html_url ?? null,
        }, now);
        run = await getRun(env, run.id);
      } else if (now.getTime() - dispatchedAt > 15 * 60 * 1000) {
        await updateRun(env, run.id, {
          status: "dispatch_timeout",
          conclusion: "timed_out",
          completed_at: nowIso(now),
          error: "GitHub Actions did not expose a matching workflow run within 15 minutes",
        }, now);
        await clearSetting(env, "active_run_id");
        return null;
      } else {
        return run;
      }
    } catch (error) {
      console.error("Could not reconcile a dispatched workflow run", error);
      return run;
    }
  }

  if (githubRunId) {
    try {
      const githubRun = await githubRequest(env, `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/runs/${githubRunId}`);
      const completedAt = githubRun.status === "completed"
        ? (githubRun.updated_at ?? nowIso(now))
        : null;
      const fields = {
        status: githubRun.status,
        conclusion: githubRun.conclusion ?? null,
        started_at: githubRun.run_started_at ?? run.started_at ?? null,
        completed_at: completedAt,
        html_url: githubRun.html_url ?? run.html_url ?? null,
        commit_sha: githubRun.head_sha ?? null,
      };
      if (githubRun.status === "completed") {
        const summary = await fetchLatestSummary(env);
        if (summary) {
          fields.fetched = summary.fetched;
          fields.new_count = summary.newCount;
          fields.live_count = summary.liveCount;
          fields.stale_count = summary.staleCount;
          fields.unverified_count = summary.unverifiedCount;
          fields.published_count = summary.publishedCount;
          fields.data_generated_at = summary.generatedAt;
        }
      }
      await updateRun(env, run.id, fields, now);
      if (githubRun.status === "completed") {
        await clearSetting(env, "active_run_id");
      }
    } catch (error) {
      console.error("Could not refresh workflow run status", error);
    }
  }
  return getRun(env, run.id);
}

async function dispatchCrawl(env, trigger, now = new Date()) {
  requireGithub(env);
  const timestamp = nowIso(now);
  const inserted = await env.DB.prepare(
    "INSERT INTO runs (trigger, status, dispatched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(trigger, "dispatching", timestamp, timestamp, timestamp).run();
  const id = inserted.meta.last_row_id;
  try {
    await githubRequest(
      env,
      `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW}/dispatches`,
      { method: "POST", body: { ref: env.GITHUB_REF } },
    );
  } catch (error) {
    await updateRun(env, id, {
      status: "dispatch_failed",
      conclusion: "failure",
      completed_at: timestamp,
      error: error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000),
    }, now);
    throw new ApiError(502, "Could not dispatch the GitHub Actions crawl", "github_dispatch_failed");
  }
  await writeSetting(env, "active_run_id", id, now);
  await writeSetting(env, "last_dispatch_at", timestamp, now);
  return getRun(env, id);
}

export async function runSchedulerTick(env, now = new Date()) {
  await reconcileActiveRun(env, now).catch((error) => console.error("Scheduled reconciliation failed", error));
  const active = await readSetting(env, "active_run_id");
  if (active) return { action: "active", runId: Number(active) };
  if (!env.GITHUB_TOKEN) return { action: "unconfigured" };
  const interval = await getIntervalMinutes(env);
  const lastDispatchAt = await readSetting(env, "last_dispatch_at");
  const due = !lastDispatchAt || now.getTime() - new Date(lastDispatchAt).getTime() >= interval * 60 * 1000;
  if (!due) return { action: "not_due", intervalMinutes: interval, lastDispatchAt };
  try {
    const run = await dispatchCrawl(env, "schedule", now);
    return { action: "dispatched", runId: run?.id ?? null, intervalMinutes: interval };
  } catch (error) {
    console.error("Scheduled dispatch failed", error);
    return { action: "dispatch_failed", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function buildState(env, now = new Date(), { includeStatuses = false } = {}) {
  try {
    await reconcileActiveRun(env, now);
  } catch (error) {
    console.error("State reconciliation failed", error);
  }
  const intervalMinutes = await getIntervalMinutes(env);
  const lastDispatchAt = await readSetting(env, "last_dispatch_at");
  const activeId = await readSetting(env, "active_run_id");
  const activeRun = activeId ? await getRun(env, Number(activeId)) : null;
  const runs = await listRuns(env, 12);
  const jobStatuses = includeStatuses ? await listJobStatuses(env) : {};
  const dueAt = lastDispatchAt
    ? new Date(new Date(lastDispatchAt).getTime() + intervalMinutes * 60 * 1000).toISOString()
    : nowIso(now);
  return {
    ok: true,
    now: nowIso(now),
    backend: {
      version: "1.0.0",
      githubConfigured: Boolean(env.GITHUB_TOKEN),
      adminConfigured: Boolean(env.ADMIN_TOKEN),
      viewerAuthorized: Boolean(includeStatuses),
      githubRepo: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
    },
    schedule: {
      intervalMinutes,
      lastDispatchAt,
      nextRunAt: activeRun ? null : dueAt,
      dueNow: activeRun ? false : !lastDispatchAt || now.getTime() >= new Date(dueAt).getTime(),
      activeRun,
    },
    runs,
    jobStatuses,
  };
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });
  if (!url.pathname.startsWith("/api/")) {
    return jsonResponse({
      ok: true,
      service: "job-radar-scheduler",
      endpoints: ["/api/health", "/api/state", "/api/schedule", "/api/run", "/api/jobs/:key/status"],
    });
  }
  if (url.pathname === "/api/health" && method === "GET") {
    return jsonResponse({ ok: true, now: nowIso() });
  }
  if (url.pathname === "/api/auth/check" && method === "POST") {
    authorize(request, env);
    return jsonResponse({ ok: true });
  }
  if (url.pathname === "/api/state" && method === "GET") {
    return jsonResponse(await buildState(env, new Date(), { includeStatuses: adminAuthorized(request, env) }));
  }
  if (url.pathname === "/api/schedule" && method === "PUT") {
    authorize(request, env);
    const body = await readJson(request);
    const intervalMinutes = normalizeInterval(body.intervalMinutes);
    await writeSetting(env, "interval_minutes", intervalMinutes);
    return jsonResponse({ ok: true, intervalMinutes, state: await buildState(env, new Date(), { includeStatuses: true }) });
  }
  if (url.pathname === "/api/run" && method === "POST") {
    authorize(request, env);
    const active = await reconcileActiveRun(env, new Date()).catch(() => null);
    if (active && !terminal(active.status, active.conclusion)) {
      throw new ApiError(409, "A crawl run is already active; wait for it to complete", "run_active");
    }
    const run = await dispatchCrawl(env, "manual", new Date());
    return jsonResponse({ ok: true, dispatchedRun: run, state: await buildState(env, new Date(), { includeStatuses: true }) }, 202);
  }
  const jobStatusMatch = url.pathname.match(/^\/api\/jobs\/(.+)\/status$/);
  if (jobStatusMatch && method === "PUT") {
    authorize(request, env);
    let jobKey;
    try {
      jobKey = decodeURIComponent(jobStatusMatch[1]);
    } catch {
      throw new ApiError(400, "Job key is not valid URL encoding", "invalid_job_key");
    }
    if (!jobKey || jobKey.length > MAX_JOB_KEY_LENGTH) {
      throw new ApiError(400, "Job key is missing or too long", "invalid_job_key");
    }
    const body = await readJson(request);
    const status = normalizeStatus(body.status);
    const timestamp = nowIso();
    if (status === "seen") {
      await env.DB.prepare("DELETE FROM job_status WHERE job_key = ?").bind(jobKey).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO job_status (job_key, status, updated_at) VALUES (?, ?, ?) ON CONFLICT(job_key) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at",
      ).bind(jobKey, status, timestamp).run();
    }
    return jsonResponse({
      ok: true,
      jobKey,
      status,
      updatedAt: status === "seen" ? null : timestamp,
    });
  }
  throw new ApiError(404, "API route not found", "not_found");
}

export default {
  async fetch(request, env) {
    try {
      return await handleApi(request, env);
    } catch (error) {
      return errorResponse(error);
    }
  },

  async scheduled(controller, env) {
    const timestamp = Number(controller?.scheduledTime);
    await runSchedulerTick(env, Number.isFinite(timestamp) ? new Date(timestamp) : new Date());
  },
};

export { reconcileActiveRun, dispatchCrawl };
