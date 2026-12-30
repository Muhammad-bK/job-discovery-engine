import { followRedirects, get, mapLimit } from "./http.mjs";
import { normalizeText } from "../public/radar.mjs";
import { hostOf, stripHtml } from "./normalize.mjs";

const CLOSED_PATTERNS = [
  /no longer accepting applications/i,
  /not accepting applications/i,
  /job (?:posting )?(?:is )?no longer (?:available|online|open)/i,
  /position (?:has been|is) filled/i,
  /this (?:job|position|vacancy|role) (?:has )?(?:expired|closed|been filled|been removed)/i,
  /(?:vacancy|role|position) (?:is|has been) (?:closed|filled|removed)/i,
  /job not found/i,
  /does not exist or (?:is|has been) (?:closed|removed)/i,
  /diese stelle (?:ist|wurde) (?:nicht mehr|geschlossen|besetzt)/i,
  /stellenangebot (?:ist )?nicht mehr (?:verfugbar|verfügbar|online)/i,
  /bewerbungsfrist (?:ist )?abgelaufen/i,
  /job (?:existiert )?nicht mehr/i,
  /page not found/i,
];

const THIRD_PARTY_HOSTS = [
  "linkedin.com",
  "indeed.com",
  "stepstone.de",
  "stepstone.com",
  "xing.com",
  "glassdoor.com",
  "monster.com",
  "monster.de",
  "arbeitsagentur.de",
  "jobware.de",
  "kimeta.de",
  "stellenanzeigen.de",
];

const MANAGED_SOURCE_PRIORITY = 30;
const hostPaceState = new Map();
const TITLE_STOP_WORDS = new Set([
  "and",
  "the",
  "for",
  "with",
  "senior",
  "junior",
  "lead",
  "principal",
  "staff",
  "working",
  "student",
  "werkstudent",
  "engineer",
  "engineering",
  "developer",
  "software",
  "platform",
  "data",
  "full",
  "stack",
  "backend",
  "frontend",
  "remote",
  "hybrid",
  "onsite",
  "role",
  "job",
  "mwd",
  "mfd",
  "wmd",
  "all",
  "genders",
]);

function isSubdomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function isThirdPartyHost(host) {
  return THIRD_PARTY_HOSTS.some((domain) => isSubdomain(host, domain));
}

async function paceHost(host, minIntervalMs) {
  if (!minIntervalMs || minIntervalMs <= 0 || !host) return;
  let state = hostPaceState.get(host);
  if (!state) {
    state = { tail: Promise.resolve(), nextAllowed: 0 };
    hostPaceState.set(host, state);
  }
  const previous = state.tail;
  let release;
  state.tail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  const wait = Math.max(0, state.nextAllowed - Date.now());
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  state.nextAllowed = Date.now() + minIntervalMs;
  release();
}

export function parseAtsUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const segments = parsed.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));

  if (
    ["job-boards.greenhouse.io", "job-boards.eu.greenhouse.io", "boards.greenhouse.io", "boards.eu.greenhouse.io"].includes(host)
  ) {
    const jobsIndex = segments.indexOf("jobs");
    if (jobsIndex >= 1 && segments[jobsIndex + 1]) {
      return {
        type: "greenhouse",
        board: segments[0],
        id: segments[jobsIndex + 1],
        apiUrl: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(segments[0])}/jobs/${encodeURIComponent(segments[jobsIndex + 1])}`,
      };
    }
  }

  if (host === "jobs.ashbyhq.com" && segments.length >= 2) {
    return {
      type: "ashby",
      org: segments[0],
      id: segments[1],
      apiUrl: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(segments[0])}`,
    };
  }

  if (host === "jobs.smartrecruiters.com" && segments.length >= 2) {
    const id = segments[1].split("-")[0];
    return {
      type: "smartrecruiters",
      company: segments[0],
      id,
      apiUrl: `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(segments[0])}/postings/${encodeURIComponent(id)}`,
    };
  }

  if (["jobs.lever.co", "jobs.eu.lever.co"].includes(host) && segments.length >= 2) {
    return {
      type: "lever",
      org: segments[0],
      id: segments[1],
      apiUrl: `https://api.lever.co/v0/postings/${encodeURIComponent(segments[0])}?mode=json`,
    };
  }

  if (host.endsWith(".jobs.personio.de")) {
    const jobIndex = segments.findIndex((segment) => ["job", "jobs"].includes(segment.toLowerCase()));
    if (jobIndex >= 0 && segments[jobIndex + 1]) {
      const slug = host.slice(0, -".jobs.personio.de".length);
      return {
        type: "personio",
        slug,
        id: segments[jobIndex + 1],
        apiUrl: `https://${host}/xml`,
      };
    }
  }

  return null;
}

function result(status, method, reason, extra = {}) {
  return {
    status,
    method,
    reason,
    confidence: extra.confidence ?? (status === "verified_live" ? "high" : "medium"),
    httpStatus: extra.httpStatus ?? null,
    canonicalUrl: extra.canonicalUrl ?? "",
    checkedAt: new Date().toISOString(),
  };
}

function inferStatusFromHttp(response, url, label) {
  if (response.status === 404 || response.status === 410) {
    return result("stale", "http_status", `${label} returned HTTP ${response.status}; the posting has been removed`, {
      httpStatus: response.status,
      canonicalUrl: url,
      confidence: "high",
    });
  }
  if (!response.ok) {
    return result("unverified", "http_status", `${label} returned HTTP ${response.status}; liveness could not be confirmed`, {
      httpStatus: response.status,
      canonicalUrl: url,
    });
  }
  return null;
}

function containsClosedMarker(html) {
  const text = stripHtml(html).slice(0, 120_000);
  return CLOSED_PATTERNS.some((pattern) => pattern.test(text));
}

function distinctiveTitleTokens(title) {
  return normalizeText(title)
    .split(" ")
    .map((token) => token.replace(/[^a-z0-9]/g, ""))
    .filter((token) => token.length > 2 && !TITLE_STOP_WORDS.has(token))
    .filter((token, index, all) => all.indexOf(token) === index)
    .slice(0, 8);
}

function pageLooksLikeJob(html, title) {
  const tokens = distinctiveTitleTokens(title);
  if (!tokens.length) return true;
  const text = normalizeText(stripHtml(html).slice(0, 180_000));
  const hits = tokens.filter((token) => new RegExp(`(?<![a-z0-9])${token}(?![a-z0-9])`).test(text)).length;
  return hits >= Math.min(2, tokens.length);
}

async function cached(ctx, key, loader) {
  if (!ctx.cache) ctx.cache = new Map();
  if (!ctx.cache.has(key)) ctx.cache.set(key, loader());
  return ctx.cache.get(key);
}

async function checkAts(ats, ctx) {
  try {
    if (ats.type === "greenhouse") {
      const response = await get(ats.apiUrl, { ...ctx.http, accept: "application/json" });
      if (response.status === 404 || response.status === 410) {
        return result("stale", "ats_api", `Greenhouse no longer returns job ${ats.id} for employer board "${ats.board}"`, {
          httpStatus: response.status,
          canonicalUrl: ats.apiUrl,
        });
      }
      if (!response.ok) {
        return result("unverified", "ats_api", `Greenhouse returned HTTP ${response.status}; liveness could not be confirmed`, {
          httpStatus: response.status,
        });
      }
      const payload = response.json;
      if (String(payload.id ?? "") !== String(ats.id)) {
        return result("unverified", "ats_api", "Greenhouse returned a response, but not the expected job id", {
          httpStatus: response.status,
        });
      }
      return result("verified_live", "ats_api", "Present in the employer's live Greenhouse board", {
        httpStatus: response.status,
        confidence: "high",
      });
    }

    if (ats.type === "ashby") {
      const response = await cached(ctx, `ashby:${ats.org}`, async () => {
        const board = await get(ats.apiUrl, { ...ctx.http, accept: "application/json" });
        return { status: board.status, ok: board.ok, payload: board.ok ? board.json : null };
      });
      if (!response.ok) {
        return result("unverified", "ats_api", `Ashby board returned HTTP ${response.status}; liveness could not be confirmed`, {
          httpStatus: response.status,
        });
      }
      const match = (response.payload?.jobs ?? []).find(
        (item) => String(item.id) === String(ats.id) || String(item.jobUrl ?? "").includes(String(ats.id)),
      );
      if (!match || match.isListed === false) {
        return result("stale", "ats_api", "The job is no longer listed on the employer's Ashby board", {
          httpStatus: response.status,
          confidence: "high",
        });
      }
      return result("verified_live", "ats_api", "Present on the employer's live Ashby board", {
        httpStatus: response.status,
        confidence: "high",
      });
    }

    if (ats.type === "smartrecruiters") {
      const response = await get(ats.apiUrl, { ...ctx.http, accept: "application/json" });
      if (response.status === 404 || response.status === 410) {
        return result("stale", "ats_api", `SmartRecruiters no longer returns job ${ats.id} for ${ats.company}`, {
          httpStatus: response.status,
          confidence: "high",
        });
      }
      if (!response.ok) {
        return result("unverified", "ats_api", `SmartRecruiters returned HTTP ${response.status}; liveness could not be confirmed`, {
          httpStatus: response.status,
        });
      }
      const payload = response.json;
      if (String(payload.id ?? "") !== String(ats.id)) {
        return result("unverified", "ats_api", "SmartRecruiters returned a response, but not the expected job id", {
          httpStatus: response.status,
        });
      }
      return result("verified_live", "ats_api", "Present in the employer's live SmartRecruiters feed", {
        httpStatus: response.status,
        confidence: "high",
      });
    }

    if (ats.type === "lever") {
      const response = await cached(ctx, `lever:${ats.org}`, async () => {
        const board = await get(ats.apiUrl, { ...ctx.http, accept: "application/json" });
        return { status: board.status, ok: board.ok, payload: board.ok ? board.json : null };
      });
      if (!response.ok) {
        return result("unverified", "ats_api", `Lever board returned HTTP ${response.status}; liveness could not be confirmed`, {
          httpStatus: response.status,
        });
      }
      const found = (Array.isArray(response.payload) ? response.payload : []).some(
        (item) => String(item.id) === String(ats.id),
      );
      if (!found) {
        return result("stale", "ats_api", "The job is no longer listed on the employer's Lever board", {
          httpStatus: response.status,
          confidence: "high",
        });
      }
      return result("verified_live", "ats_api", "Present on the employer's live Lever board", {
        httpStatus: response.status,
        confidence: "high",
      });
    }

    if (ats.type === "personio") {
      const response = await cached(ctx, `personio:${ats.slug}`, async () => {
        const feed = await get(ats.apiUrl, { ...ctx.http, accept: "application/xml,text/xml" });
        return { status: feed.status, ok: feed.ok, text: feed.text };
      });
      if (!response.ok) {
        return result("unverified", "ats_api", `Personio feed returned HTTP ${response.status}; liveness could not be confirmed`, {
          httpStatus: response.status,
        });
      }
      if (!new RegExp(`<id>\\s*${ats.id}\\s*</id>`).test(response.text)) {
        return result("stale", "ats_api", "The job is no longer present in the employer's Personio feed", {
          httpStatus: response.status,
          confidence: "high",
        });
      }
      return result("verified_live", "ats_api", "Present in the employer's live Personio feed", {
        httpStatus: response.status,
        confidence: "high",
      });
    }
  } catch (error) {
    return result("unverified", "ats_api", `Employer-side check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result("unverified", "ats_api", "Unsupported applicant-tracking system; liveness could not be confirmed");
}

async function checkDirectPage(url, job, ctx, { allowEmployerPage = true } = {}) {
  let response;
  try {
    response = await get(url, {
      ...ctx.http,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      maxBytes: 4 * 1024 * 1024,
    });
  } catch (error) {
    return result("unverified", "direct_http", `Page request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const statusResult = inferStatusFromHttp(response, response.url || url, "The application page");
  if (statusResult) return statusResult;
  if (containsClosedMarker(response.text)) {
    return result("stale", "page_marker", "The application page contains an explicit closed/expired-posting message", {
      httpStatus: response.status,
      canonicalUrl: response.url || url,
      confidence: "high",
    });
  }
  if (!allowEmployerPage) {
    return result("unverified", "third_party", "The listing redirects to a third-party job board; employer-side liveness could not be confirmed", {
      httpStatus: response.status,
      canonicalUrl: response.url || url,
    });
  }
  if (!pageLooksLikeJob(response.text, job.title)) {
    return result("unverified", "direct_http", "The page is reachable, but the role title no longer appears on it", {
      httpStatus: response.status,
      canonicalUrl: response.url || url,
    });
  }
  return result("verified_live", "direct_http", "Employer/application page returned HTTP 200 with the role title and no closure message", {
    httpStatus: response.status,
    canonicalUrl: response.url || url,
    confidence: "medium",
  });
}

async function verifyDirectSource(job) {
  if (job.feedState?.status === "removed") {
    return result("stale", "ats_feed", "The role disappeared from the employer feed while this crawl was running", {
      httpStatus: job.feedState.httpStatus ?? 404,
      canonicalUrl: job.url,
      confidence: "high",
    });
  }
  if (job.feedState?.status === "failed") {
    return result("unverified", "ats_feed", "The employer feed returned an error while hydrating this role", {
      httpStatus: job.feedState.httpStatus ?? null,
      canonicalUrl: job.url,
    });
  }
  const label = job.ats?.type === "greenhouse" ? "Greenhouse" : job.ats?.type === "ashby" ? "Ashby" : job.ats?.type === "smartrecruiters" ? "SmartRecruiters" : job.sourceLabel;
  return result("verified_live", "employer_feed", `Returned by the employer's live ${label} feed during this crawl`, {
    canonicalUrl: job.url,
    confidence: "high",
  });
}

async function verifyPlatformJob(job, ctx) {
  const hint = job.applyHint || `${job.url.replace(/\/$/, "")}/apply`;
  const pacingMs = Number(ctx.platformPacingMs ?? 0);
  let redirect;
  try {
    redirect = await followRedirects(hint, {
      ...ctx.http,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      maxBytes: 4 * 1024 * 1024,
      beforeRequest: (requestUrl) => paceHost(hostOf(requestUrl), pacingMs),
    });
  } catch (error) {
    return {
      updatedApplyUrl: "",
      verification: result("unverified", "apply_link", `Could not follow the platform apply link: ${error instanceof Error ? error.message : String(error)}`),
    };
  }

  const finalUrl = redirect.url || hint;
  const finalHost = hostOf(finalUrl);
  const ats = parseAtsUrl(finalUrl);
  if (ats) {
    return {
      updatedApplyUrl: finalUrl,
      verification: await checkAts(ats, ctx),
    };
  }

  const statusResult = inferStatusFromHttp(redirect, finalUrl, "The platform apply link");
  if (statusResult) return { updatedApplyUrl: finalUrl, verification: statusResult };

  if (finalHost === hostOf(job.url)) {
    const marker = containsClosedMarker(redirect.text);
    return {
      updatedApplyUrl: job.url,
      verification: marker
        ? result("stale", "page_marker", "The aggregator apply page contains an explicit closed-posting message", {
          httpStatus: redirect.status,
          canonicalUrl: finalUrl,
          confidence: "high",
        })
        : result("unverified", "platform_only", "The apply link stays on the aggregator; employer-side status could not be confirmed", {
          httpStatus: redirect.status,
          canonicalUrl: finalUrl,
        }),
    };
  }

  if (isThirdPartyHost(finalHost)) {
    return {
      updatedApplyUrl: finalUrl,
      verification: await checkDirectPage(finalUrl, job, ctx, { allowEmployerPage: false }),
    };
  }

  return {
    updatedApplyUrl: finalUrl,
    verification: await checkDirectPage(finalUrl, job, ctx, { allowEmployerPage: true }),
  };
}

export async function verifyJob(job, ctx) {
  if (job.ats && job.sourcePriority >= MANAGED_SOURCE_PRIORITY) {
    return { ...job, verification: await verifyDirectSource(job) };
  }
  if (job.needsResolution) {
    const { updatedApplyUrl, verification } = await verifyPlatformJob(job, ctx);
    return {
      ...job,
      applyUrl: updatedApplyUrl || job.applyUrl,
      verification,
    };
  }
  return {
    ...job,
    verification: await checkDirectPage(job.applyUrl || job.url, job, ctx),
  };
}

export async function verifyJobs(jobs, ctx) {
  const concurrency = Math.max(1, Number(ctx.verificationConcurrency ?? 4));
  return mapLimit(jobs, concurrency, async (job) => verifyJob(job, ctx));
}

export { CLOSED_PATTERNS };
