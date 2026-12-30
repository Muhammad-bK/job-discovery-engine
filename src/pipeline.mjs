import { get, mapLimit } from "./http.mjs";
import {
  canonicalCompany,
  canonicalTitle,
  normalizeDescription,
  primaryCity,
} from "./normalize.mjs";

function normalizedUrlKey(job) {
  if (job.ats) {
    if (job.ats.type === "greenhouse") return `greenhouse:${job.ats.board}:${job.ats.id}`;
    if (job.ats.type === "ashby") return `ashby:${job.ats.org}:${job.ats.id}`;
    if (job.ats.type === "smartrecruiters") return `smartrecruiters:${job.ats.company}:${job.ats.id}`;
  }
  if (job.needsResolution) return "";
  try {
    const url = new URL(job.applyUrl || job.url);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|gh_|lever-|source|ref$)/i.test(key)) url.searchParams.delete(key);
    }
    return `url:${url.origin}${url.pathname}${url.search}`.toLowerCase();
  } catch {
    return "";
  }
}

function companyTitleKey(job) {
  const company = canonicalCompany(job.company);
  const title = canonicalTitle(job.title);
  const city = primaryCity(job.location);
  if (!company || !title || !city) return "";
  return `${company}|${title}|${city}`;
}

/**
 * Collapse duplicate vacancies before spending requests on liveness checks.
 * Employer/ATS records win over aggregator records, because their IDs are stronger
 * and their descriptions are the canonical ones. Duplicate evidence is retained
 * in `alsoSeenOn` so a platform sighting is not lost.
 */
export function dedupeJobs(jobs) {
  const ordered = [...jobs].sort((a, b) => {
    if (b.sourcePriority !== a.sourcePriority) return b.sourcePriority - a.sourcePriority;
    const aTime = a.postedAt ? new Date(a.postedAt).getTime() : 0;
    const bTime = b.postedAt ? new Date(b.postedAt).getTime() : 0;
    return bTime - aTime;
  });
  const kept = [];
  const byUrl = new Map();
  const byCompanyTitle = new Map();
  const duplicates = [];

  for (const job of ordered) {
    const urlKey = normalizedUrlKey(job);
    const companyKey = companyTitleKey(job);
    const existing = (urlKey && byUrl.get(urlKey)) || (companyKey && byCompanyTitle.get(companyKey)) || null;
    if (existing) {
      existing.alsoSeenOn = [...new Set([...(existing.alsoSeenOn ?? []), job.sourceLabel])];
      duplicates.push({
        keptId: existing.id,
        duplicateId: job.id,
        title: job.title,
        company: job.company,
        keptSource: existing.source,
        duplicateSource: job.source,
      });
      continue;
    }
    kept.push(job);
    if (urlKey) byUrl.set(urlKey, job);
    if (companyKey) byCompanyTitle.set(companyKey, job);
  }
  return { kept, duplicates };
}

/**
 * Greenhouse's list endpoint omits descriptions. Fetch details only for jobs that
 * passed title/location filters, and treat a 404/410 here as a fresh stale signal.
 * A job that disappears between the list page and the detail request is stale, not
 * an unverified listing.
 */
export async function hydrateGreenhouseJobs(jobs, ctx) {
  const targets = new Set(
    jobs
      .filter((job) => job.ats?.type === "greenhouse" && !job.description)
      .map((job) => job.id),
  );
  if (!targets.size) return { jobs, hydrated: 0, failed: 0 };

  let hydrated = 0;
  let failed = 0;
  const hydratedJobs = await mapLimit(jobs, 4, async (job) => {
    if (!targets.has(job.id) || job.ats?.type !== "greenhouse") return job;
    const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(job.ats.board)}/jobs/${encodeURIComponent(job.ats.id)}`;
    try {
      const response = await get(apiUrl, { ...ctx.http, accept: "application/json" });
      if (response.status === 404 || response.status === 410) {
        failed += 1;
        return { ...job, feedState: { status: "removed", httpStatus: response.status } };
      }
      if (!response.ok) {
        failed += 1;
        return { ...job, feedState: { status: "failed", httpStatus: response.status } };
      }
      const payload = response.json;
      if (String(payload.id ?? "") !== String(job.ats.id)) {
        failed += 1;
        return { ...job, feedState: { status: "failed", httpStatus: response.status } };
      }
      hydrated += 1;
      return {
        ...job,
        description: normalizeDescription(payload.content) || job.description,
        feedState: { status: "live", httpStatus: response.status },
      };
    } catch {
      failed += 1;
      return { ...job, feedState: { status: "failed", httpStatus: null } };
    }
  });
  return { jobs: hydratedJobs, hydrated, failed };
}
