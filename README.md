# Job Radar

**Live app:** [muhammad-bk.github.io/job-discovery-engine](https://muhammad-bk.github.io/job-discovery-engine/)  
**Repository:** [github.com/Muhammad-bK/job-discovery-engine](https://github.com/Muhammad-bK/job-discovery-engine)  
**Scheduler API:** [job-radar-scheduler.job-radar-mbk.workers.dev](https://job-radar-scheduler.job-radar-mbk.workers.dev) (Cloudflare Workers Free + D1)

Job Radar is an evidence-first job search app. It crawls public job feeds, follows each lead back
to the employer's applicant-tracking system, removes listings the employer has already taken down,
and ranks the remaining jobs against a CV-derived MLOps and AI infrastructure profile.

Three free pieces make up the live system:

- **GitHub Actions** runs the crawler, commits the verified feed and deploys GitHub Pages.
- **Cloudflare Workers + D1** (free tier) is the scheduler and state store: it checks the clock
  every minute, dispatches a crawl when the interval is due, and stores run history and
  Saved/Applied/Ignored job states.
- **GitHub Pages** serves the static frontend, which loads the latest feed, the compact CV profile
  and the scheduler API.

No paid server is required. Cloudflare's free plan includes one-minute Cron Triggers and D1; GitHub
Actions is free for public repositories. The Worker deliberately contains no crawler so it stays
inside Cloudflare's free CPU and subrequest limits. See [`worker/README.md`](worker/README.md) for
the scheduler's bootstrap, API and limits.

## What makes it different

Job boards are good at finding postings and bad at noticing when a role disappears. Job Radar treats
an aggregator listing as a lead, not as proof of a live vacancy:

1. **Collect** from public feeds: Arbeitnow, Greenhouse, Ashby and SmartRecruiters.
2. **Screen** by target role and location, then collapse duplicate sightings before making extra requests.
3. **Follow the apply link** for aggregator jobs. Arbeitnow apply links redirect to the employer's page.
4. **Ask the employer's system** whether the role still exists. Greenhouse, Ashby, SmartRecruiters,
   Lever and Personio have public status endpoints; other employer pages are checked for explicit closure messages.
5. **Separate uncertainty from truth.** A role is only `verified_live`, `stale` or `unverified`.
   Stale roles are blocked from rankings; unverified roles are shown in a manual-review ledger.
6. **Rank** every remaining role with deterministic, explainable rules and publish the encoded profile,
   not the source CV.

The browser re-runs the same ranking module against the published job text and profile. All scores are
reproducible from the static files.

## Liveness states

| Status | Meaning | In the ranked feed? |
| --- | --- | --- |
| `verified_live` | Returned by the employer's live ATS feed/API, or an employer page returned 200 with role-title evidence and no closure message. | Yes |
| `stale` | The employer ATS no longer returns the ID (typically 404/410), or the final page contains an explicit closed/expired message. | No — moves to **Stale, blocked** |
| `unverified` | Rate-limited, JavaScript-only, third-party redirect, or otherwise not employer-confirmed. | No — moves to **Needs review** |

A job appearing on aggregator page is **not** enough to be called live. That rule is what catches
platforms that still advertise a role the company has already delisted.

## Scheduling and job history

The scheduler interval is stored in D1 and can be set in the frontend from **1 to 1,440 minutes**
(one minute to one day). A Cron Trigger wakes the Worker every minute. If no crawl is active and
`now - last_dispatch_at >= interval`, the Worker dispatches `refresh-jobs.yml` through the GitHub
API and records the dispatch, start and finish times.

- Runs **never overlap**: at a one-minute setting the next crawl starts after the previous one
  completes. Real cadence is therefore best-effort and bounded by GitHub Actions queue time plus
  the roughly one-to-two-minute crawl.
- The Worker is the only scheduler in the live deployment: `refresh-jobs.yml` has no independent
  schedule, but can still be run manually through `workflow_dispatch`.
- Every verified or failed listing is annotated with a stable `historyKey`, `firstSeenAt`,
  `lastSeenAt`, `seenCount`, `newSinceLastRun` and `isFirstSeen`. History lives in
  [`public/data/history.json`](public/data/history.json); the previous `jobs.json` is used to
  bootstrap history when upgrading an older checkout.
- The UI filters and badges distinguish **new since the last fetch**, **seen before**, and
  **not worked on**. Manual states are **Saved**, **Applied** and **Ignored**; clicking the active
  state again clears it back to “seen”. Manual states live in D1 and are returned only to a client
  presenting the admin token.

The scheduler and history are intentionally separate from ranking: a job can be new, seen,
verified live and ranked; those are independent facts.

## Ranking

The profile lives in [`public/data/profile.json`](public/data/profile.json) and was built from the
candidate's November 2026 CV. It contains only a compact career summary, target tracks, location
preferences, language levels and a weighted skill catalogue. No email address, phone number, photo
or CV file is committed.

| Component | Weight | What moves it |
| --- | ---: | --- |
| Skills | 35% | Weighted matches between the CV skill catalogue and the full posting text |
| Role alignment | 25% | Title/description alignment with MLOps/AI infrastructure, platform, backend and data tracks |
| Location | 15% | Erlangen/Nuremberg, then Bavaria, Germany, Europe/remote; non-target remote regions are excluded |
| Eligibility | 15% | Penalties for mandatory C1/C2 German, senior/lead/principal titles, excessive years, PhD or clearance requirements |
| Freshness | 10% | Newer postings score higher over a 45-day window |

Each score is the weighted sum of five 0–100 component scores. Every card exposes the breakdown,
matched CV skills, watch-outs and the liveness evidence. The ranking is a transparent estimate, not a
hiring decision.

## Architecture

```mermaid
flowchart LR
    Cron[Cloudflare Cron<br/>every minute] --> Scheduler{Due and idle?}
    Scheduler -->|yes| Dispatch[Dispatch workflow]
    Scheduler -->|no| Idle[Wait for next minute]
    Dispatch --> Actions[GitHub Actions<br/>refresh + deploy]
    Actions --> Crawl[Node.js crawler]
    Feeds[Public job feeds<br/>Arbeitnow · Greenhouse<br/>Ashby · SmartRecruiters] --> Crawl
    Crawl --> Filter[Title + location screening]
    Filter --> Dedupe[Dedupe before verification]
    Dedupe --> Verify[Employer-side liveness checks]
    Verify -->|verified live| Rank[Deterministic CV ranking]
    Verify -->|stale| Blocked[Blocked ledger]
    Verify -->|unverified| Review[Manual review ledger]
    Verify --> History[Stable keys + new/seen history]
    History --> Rank
    History --> Data[public/data/jobs.json + history.json]
    Rank --> Data
    Blocked --> Data
    Review --> Data
    Profile[public/data/profile.json] --> Rank
    Data --> Pages[GitHub Pages static site]
    Profile --> Pages
    Browser[Browser<br/>filters + ranking preview] --> Pages
    Browser -->|admin token for writes| Scheduler
    Scheduler <--> D1[(D1<br/>interval · runs · job states)]
```

### Repository map

| Path | Purpose |
| --- | --- |
| `src/crawl.mjs` | Pipeline entry point, stats, output JSON |
| `src/sources.mjs` | Public-feed connectors and their filtering |
| `src/verify.mjs` | Apply-link resolution, ATS checks and closure markers |
| `src/pipeline.mjs` | Duplicate collapse and Greenhouse detail hydration |
| `src/history.mjs` | Stable job keys, dedupe by resolved ATS ID, new/seen history |
| `src/filters.mjs` | Title/location screening helpers |
| `src/normalize.mjs`, `src/http.mjs` | Normalization, HTML-to-text, retrying GET and redirect helpers |
| `public/radar.mjs` | Shared deterministic ranking + filtering module used by Node and the browser |
| `public/app.js` | Static UI rendering, tabs, filters and expandable evidence |
| `config/sources.json` | Enabled feeds, employer boards, query set and crawl limits |
| `public/data/profile.json` | Public, CV-derived ranking profile |
| `public/data/jobs.json` | Generated crawl result — do not edit by hand |
| `public/data/history.json` | Generated stable-key history with first/last seen and seen counts |
| `public/data/app-config.json` | Optional `apiBase` URL for the scheduler API |
| `worker/` | Cloudflare Worker + D1 schema and deployment guide |
| `tests/` | Fixture tests for ranking, liveness, dedupe and normalization |
| `.github/workflows/` | Tests, refresh + Pages deploy, push-to-main deploy, manual Worker deploy |

## Run locally

Requirements for the crawler/frontend: Node.js 20+ and internet access. There are no runtime
dependencies to install. The scheduler tooling needs Node.js 22.19+.

```powershell
npm test          # fixture tests, no network
npm run crawl     # live crawl, writes jobs.json + history.json
npm run serve     # http://127.0.0.1:4173
```

The crawl logs source counts, verification totals, the top 10 and stale blockers. A daily schedule
scans several thousand feed rows, makes a small number of targeted employer checks and takes a
minute or two because apply-link requests are paced per host.

To exercise the scheduler locally, install its tooling and follow the local-development section in
[`worker/README.md`](worker/README.md):

```powershell
cd worker
npm install
npm run db:migrate:local
npm run dev
```

For local UI testing, pass the API URL as a query parameter:
`http://127.0.0.1:4173/?api=http://127.0.0.1:8787`. Set `apiBase` in
`public/data/app-config.json` for a deployed Worker.

The app is served from `public/`; it loads `data/jobs.json` and `data/profile.json` and uses no
external scripts, fonts or trackers.

## Configuration

### Sources

[`config/sources.json`](config/sources.json) controls the crawl:

- `arbeitnow.pages`: number of 300-row API pages to scan.
- `greenhouse.companies`: `board-slug: "Display Name"` pairs.
- `ashby.companies`: `organisation-slug: "Display Name"` pairs.
- `smartrecruiters.companies` + `queries`: searched per employer and country (`de`).
- `verificationConcurrency`, `platformPacingMs`: bounded concurrency and per-host spacing for apply links.
- `maxJobs`: maximum number of ranked roles published (the default publishes every verified-live role).

To add an employer on an existing connector, add its public board slug and display name. To add a
new ATS, implement a connector in `src/sources.mjs`, then add URL-to-API handling to
`parseAtsUrl`/`checkAts` in `src/verify.mjs` so aggregator leads can be verified against it too.

### Profile

The profile JSON has four parts:

- `targetTracks`: role keywords and relative weights for the four tracks.
- `skillGroups`: named skills, synonyms, group weights and individual weights.
- `search`: title include/exclude rules, blocked remote regions and work-type logic.
- `locations`, `weights` and `rankingNotes`: location tiers, score weights, experience years and freshness window.

Keep the source CV out of the repository. If you use another CV, create a new profile summary and do not copy contact details into the public JSON.

## Automation and deployment

The repository uses four workflows:

| Workflow | Trigger | Result |
| --- | --- | --- |
| `test.yml` | Pull requests / manual | Runs fixture tests |
| `deploy-pages.yml` | Push to `main` touching `public/`, or manual | Tests, then deploys `public/` to GitHub Pages |
| `refresh-jobs.yml` | Worker dispatch or manual | Tests, crawls, commits `jobs.json` + `history.json` when changed, then deploys Pages |
| `deploy-worker.yml` | Manual | Applies remote D1 migrations and deploys the scheduler Worker |

GitHub Pages must be configured to use **GitHub Actions** as its source. The workflows request
`pages: write`, `id-token: write` and, for the refresh commit, `contents: write`.

The refresh workflow commits with `GITHUB_TOKEN`; GitHub does not start another workflow for that
commit, so the refresh workflow deploys directly after committing. A normal push still triggers
`deploy-pages.yml`.

### Scheduler deployment

The scheduler needs a Cloudflare account, D1 database and two Worker secrets. The full one-time
steps are in [`worker/README.md`](worker/README.md#one-time-cloudflare-setup). In short:

1. `wrangler d1 create job-radar-db`, then put its id in `worker/wrangler.toml`.
2. Apply migrations, set `GITHUB_TOKEN` (Actions dispatch/read) and a random `ADMIN_TOKEN`.
3. `npm run deploy` inside `worker/`, or run the manual **Deploy scheduler Worker** workflow.
4. Put the printed `workers.dev` URL in `public/data/app-config.json` as `apiBase`.
5. Open the site's Scheduler section, unlock with the admin token, choose 1–1,440 minutes and save.

The Worker uses only the Cloudflare free plan features described in its README. The crawler still
does all network-heavy work on GitHub Actions.

## Data and privacy

- The raw CV, photo and contact details are not in this repository.
- The published profile contains only the summary, education, employer/role history, language levels,
  search preferences and skill catalogue needed to explain the ranking.
- The browser does not upload a CV or call an LLM. It loads static JSON and recomputes the ranking locally.
- Scheduler interval, run metadata and run history are public. Saved/Applied/Ignored state is
  personal and is returned by the API only with a valid admin token; the token itself is stored in
  the browser's local storage after unlocking, not in this repository.
- Only public, no-key feeds are used. No applications are submitted.
- Crawl JSON and the compact job history are public by design because this repository deploys a
  public static site. Do not add private contact data or API keys to them.

## Limitations and responsible use

- Public endpoints and page markup change. A source can return partial results, and an unknown
  listing can be marked `unverified` rather than guessed. The ledger makes that visible.
- Liveness checks are point-in-time. A role can be filled minutes after a crawl; the UI shows the
  verified time and links to the employer apply page.
- Search results are limited to the configured feeds, employers and queries. A role not crawled is
  not a judgement that it does not exist.
- Keyword scoring is deliberately inspectable, not a semantic model. It can overvalue a posting
  that lists many familiar technologies and undervalue an adjacent role with different vocabulary.
- Check each feed's terms and robots guidance before running at higher frequency or scale. The
  scheduled job is intentionally modest, paced and non-commercial.
- A one-minute scheduler setting is supported by the free Cloudflare Cron Trigger, but the actual
  crawl starts are best-effort and sequential. GitHub Actions queueing plus a one-to-two-minute
  crawl means sustained one-minute completions are not realistic. Use one minute for responsive
  queuing, not as a guarantee that a full crawl finishes every minute.
- The Worker does not crawl; it only dispatches the existing GitHub Actions workflow. This is a
  deliberate free-tier boundary, not a missing feature.

## License

[MIT](LICENSE)
