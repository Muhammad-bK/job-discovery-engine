# Job Radar scheduler Worker

This folder contains the free server-side scheduler for Job Radar. It is a Cloudflare Worker with:

- a **one-minute Cron Trigger** that checks whether a crawl is due;
- a **D1 database** holding the interval, run history and job workflow states;
- a small **JSON API** used by the GitHub Pages frontend.

The Worker does **not** crawl job boards itself. Cloudflare's free Workers plan has a 10 ms CPU
limit and 50 subrequests per invocation; the real crawl needs more than that. Instead, the Worker
dispatches the existing GitHub Actions crawl when due. GitHub-hosted Actions do the heavy network
work, commit the new feed and deploy GitHub Pages. This keeps the whole setup within free tiers:

- Workers Free: 100,000 requests/day and five Cron Triggers ([limits](https://developers.cloudflare.com/workers/platform/limits/)).
- D1 on Workers Free: 5 million rows read/day, 100,000 rows written/day and 5 GB storage
  ([pricing](https://developers.cloudflare.com/d1/platform/pricing/)).
- GitHub Actions on a public repository: free runner minutes.
- GitHub Pages: free static hosting.

A Cron Trigger can run every minute; changes to a cron expression can take up to 15 minutes to
propagate after deployment ([Cloudflare docs](https://developers.cloudflare.com/workers/configuration/cron-triggers/)).
The **actual start** at a one-minute setting is best-effort: runs never overlap, and GitHub Actions
queueing plus the crawl duration (about one to two minutes) determine real-world cadence.

## One-time Cloudflare setup

You need a Cloudflare account on the free plan and Node.js **22.19 or newer** to run Wrangler 4.177+
locally. (The crawler and Pages frontend still run on Node 20.)

```powershell
cd worker
npm install
npx wrangler login

# Create the D1 database once.
npx wrangler d1 create job-radar-db
```

Copy the returned `database_id` into `wrangler.toml`, replacing the all-zero placeholder. Then
apply the schema:

```powershell
npm run db:migrate:remote
```

Set two Worker secrets:

```powershell
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put ADMIN_TOKEN
```

- `GITHUB_TOKEN` is a fine-grained or classic GitHub token for `Muhammad-bK/job-discovery-engine`
  with permission to dispatch/read Actions workflows. A classic token needs `repo` and `workflow`.
  The repo's own `GITHUB_TOKEN` cannot be used for this because it is scoped to a single workflow run.
- `ADMIN_TOKEN` is a long random string you choose. The frontend sends it as `Authorization: Bearer`
  for interval changes, manual runs and Saved/Applied/Ignored updates. It is never committed.

Deploy:

```powershell
npm run deploy
```

Wrangler prints the Worker URL, normally
`https://job-radar-scheduler.<your-subdomain>.workers.dev`. Put that URL in
`public/data/app-config.json` (the `apiBase` field, no trailing slash) and commit it. The GitHub
Pages frontend will then load the scheduler state from the Worker.

You can also deploy through **Actions → Deploy scheduler Worker**. Add repository secrets
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` first. The token needs Workers Scripts edit and
D1 edit access.

## API

| Method | Route | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | none | Liveness check |
| `GET` | `/api/state` | none | Interval, next-run time, active/last runs, recent run history, all job states |
| `PUT` | `/api/schedule` | admin | `{ "intervalMinutes": 1..1440 }` |
| `POST` | `/api/run` | admin | Dispatch a crawl now (returns 409 if a run is active) |
| `PUT` | `/api/jobs/:historyKey/status` | admin | `{ "status": "seen" \| "saved" \| "applied" \| "ignored" }`; `seen` clears the manual state |
| `POST` | `/api/auth/check` | admin | Verify an admin token before unlocking the UI |

All API responses are JSON and include CORS headers. Only the four write operations require the
admin token; reads are public because the job feed is public.

## How a tick works

Every minute Cloudflare calls `scheduled()`:

1. If a run is active, reconcile it with GitHub Actions and skip dispatch.
2. Otherwise read `interval_minutes` and `last_dispatch_at`.
3. If `now - last_dispatch_at >= interval`, dispatch `refresh-jobs.yml` via `workflow_dispatch`.
4. Record the dispatch time and track the GitHub run until completion.
5. On completion, read `public/data/jobs.json` and attach the run's new/live/stale/unverified totals
   to the D1 run row.

The job is dispatched at most once per interval, runs are sequential, and every dispatch/start/end
timestamp is visible in the UI's recent-fetch table.

## Job history and manual states

The crawler itself writes `public/data/history.json` containing stable job keys and
`firstSeenAt`/`lastSeenAt`/`seenCount`/`lastRunAt`. That gives the UI:

- `newSinceLastRun`: absent from the immediately previous successful crawl;
- `isFirstSeen`: never present in any earlier crawl.

The D1 `job_status` table adds manual states keyed by the same stable key. Its values are only
`saved`, `applied` and `ignored`; absence means “seen but not worked on”.

## Local development

After `npm install` and `npx wrangler d1 migrations apply job-radar-db --local`:

```powershell
npm run dev
```

Create a local `.dev.vars` file (ignored by Git):

```dotenv
ADMIN_TOKEN=local-test-token
GITHUB_TOKEN=test-github-token
GITHUB_API_BASE=http://127.0.0.1:8788
GITHUB_RAW_BASE=http://127.0.0.1:8788/raw
DEFAULT_INTERVAL_MINUTES=60
```

The `GITHUB_API_BASE` override is only for local tests against a mock GitHub API; omit it in
production. Trigger a scheduled tick locally with:

```powershell
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?format=json"
```

On Windows, Wrangler/Workerd may need `TEMP`, `TMP` and `TMPDIR` pointed at a writable folder.

## Why not crawl inside the Worker?

Cloudflare Workers Free gives each invocation 10 ms CPU and 50 subrequests. A full crawl reads
thousands of feed rows and makes dozens of employer liveness checks. The Worker therefore owns only
the clock and the state; GitHub Actions owns the crawl. This keeps each invocation tiny and keeps
the pipeline within its free allowances.
