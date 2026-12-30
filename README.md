# Job Radar

**Live app:** [muhammad-bk.github.io/job-discovery-engine](https://muhammad-bk.github.io/job-discovery-engine/)  
**Repository:** [github.com/Muhammad-bK/job-discovery-engine](https://github.com/Muhammad-bK/job-discovery-engine)

Job Radar is a static, evidence-first job search app. It crawls public job feeds, follows each
lead back to the employer's applicant-tracking system, removes listings the employer has already
taken down, and ranks the remaining jobs against a CV-derived MLOps and AI infrastructure profile.

It runs the entire static pipeline on GitHub: a scheduled GitHub Actions job crawls and verifies,
commits the resulting JSON feed, and deploys a GitHub Pages site. There is no server, database,
API key or account required.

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
    Cron[GitHub Actions<br/>daily schedule] --> Crawl[Node.js crawler]
    Feeds[Public job feeds<br/>Arbeitnow · Greenhouse<br/>Ashby · SmartRecruiters] --> Crawl
    Crawl --> Filter[Title + location screening]
    Filter --> Dedupe[Dedupe before verification]
    Dedupe --> Verify[Employer-side liveness checks]
    Verify -->|verified live| Rank[Deterministic CV ranking]
    Verify -->|stale| Blocked[Blocked ledger]
    Verify -->|unverified| Review[Manual review ledger]
    Rank --> Data[public/data/jobs.json]
    Blocked --> Data
    Review --> Data
    Profile[public/data/profile.json] --> Rank
    Data --> Pages[GitHub Pages static site]
    Profile --> Pages
    Pages --> Browser[Browser filters + ranking preview]
```

### Repository map

| Path | Purpose |
| --- | --- |
| `src/crawl.mjs` | Pipeline entry point, stats, output JSON |
| `src/sources.mjs` | Public-feed connectors and their filtering |
| `src/verify.mjs` | Apply-link resolution, ATS checks and closure markers |
| `src/pipeline.mjs` | Duplicate collapse and Greenhouse detail hydration |
| `src/filters.mjs` | Title/location screening helpers |
| `src/normalize.mjs`, `src/http.mjs` | Normalization, HTML-to-text, retrying GET and redirect helpers |
| `public/radar.mjs` | Shared deterministic ranking + filtering module used by Node and the browser |
| `public/app.js` | Static UI rendering, tabs, filters and expandable evidence |
| `config/sources.json` | Enabled feeds, employer boards, query set and crawl limits |
| `public/data/profile.json` | Public, CV-derived ranking profile |
| `public/data/jobs.json` | Generated crawl result — do not edit by hand |
| `tests/` | Fixture tests for ranking, liveness, dedupe and normalization |
| `.github/workflows/` | Tests, scheduled refresh + deploy, and push-to-main deploy |

## Run locally

Requirements: Node.js 20+ and internet access. There are no runtime dependencies to install.

```powershell
npm test          # fixture tests, no network
npm run crawl     # live crawl, writes public/data/jobs.json
npm run serve     # http://127.0.0.1:4173
```

The crawl logs source counts, verification totals, the top 10 and stale blockers. A daily schedule
scans several thousand feed rows, makes a small number of targeted employer checks and takes a
minute or two because apply-link requests are paced per host.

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
- `maxJobs`: number of ranked roles published.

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

The repository uses three workflows:

| Workflow | Trigger | Result |
| --- | --- | --- |
| `test.yml` | Pull requests / manual | Runs fixture tests |
| `deploy-pages.yml` | Push to `main` touching `public/`, or manual | Tests, then deploys `public/` to GitHub Pages |
| `refresh-jobs.yml` | Daily `05:20 UTC`, or manual | Tests, crawls, commits `public/data/jobs.json` when changed, then deploys Pages |

GitHub Pages must be configured to use **GitHub Actions** as its source. The workflows request
`pages: write`, `id-token: write` and, for the refresh commit, `contents: write`.

The refresh workflow commits with `GITHUB_TOKEN`; GitHub does not start another workflow for that
commit, so the refresh workflow deploys directly after committing. A normal push still triggers
`deploy-pages.yml`.

## Data and privacy

- The raw CV, photo and contact details are not in this repository.
- The published profile contains only the summary, education, employer/role history, language levels,
  search preferences and skill catalogue needed to explain the ranking.
- The browser does not upload a CV or call an LLM. It loads static JSON and recomputes the ranking locally.
- Only public, no-key feeds are used. No applications are submitted.
- Crawl JSON is public by design because this repository deploys a public static site. Do not add
  private contact data or API keys to it.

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

## License

[MIT](LICENSE)
