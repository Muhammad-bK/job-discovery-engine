import {
  collapseWhitespace,
  makeJobRecord,
  normalizeDescription,
  stripHtml,
} from "./normalize.mjs";
import { getJson, mapLimit } from "./http.mjs";

const ARBEITNOW_URL = "https://www.arbeitnow.com/api/job-board-api";
const GREENHOUSE_LIST_URL = "https://boards-api.greenhouse.io/v1/boards/{board}/jobs";
const ASHBY_URL = "https://api.ashbyhq.com/posting-api/job-board/{org}";
const SMARTRECRUITERS_URL = "https://api.smartrecruiters.com/v1/companies/{company}/postings";

function newStats(id, label) {
  return {
    id,
    label,
    status: "ok",
    fetched: 0,
    candidates: 0,
    issues: [],
    durationMs: 0,
  };
}

function finishStats(stats, startedAt, { hadFailure = false } = {}) {
  stats.durationMs = Date.now() - startedAt;
  if (hadFailure || stats.issues.length) stats.status = "partial";
  if (stats.fetched === 0 && hadFailure) stats.status = "failed";
  return stats;
}

function isRemoteText(location) {
  return /remote|home[- ]?office|work from home|worldwide|anywhere/i.test(String(location ?? ""));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function fetchArbeitnow(sourceConfig, ctx) {
  const startedAt = Date.now();
  const stats = newStats("arbeitnow", "Arbeitnow");
  const jobs = [];
  try {
    const pages = Math.max(1, Number(sourceConfig.pages ?? 3));
    for (let page = 1; page <= pages; page += 1) {
      const payload = await getJson(`${ARBEITNOW_URL}?page=${page}`, ctx.http);
      const items = Array.isArray(payload.data) ? payload.data : [];
      stats.fetched += items.length;
      for (const item of items) {
        const title = collapseWhitespace(item.title);
        const location = collapseWhitespace(item.location) || (item.remote ? "Remote" : "");
        if (!ctx.titleMatcher(title)) continue;
        if (!ctx.locationMatcher({ location, remote: item.remote === true })) continue;
        const url = String(item.url ?? "");
        if (!url) continue;
        const explicitType = (item.job_types ?? []).join(" ");
        jobs.push(makeJobRecord({
          source: "arbeitnow",
          sourceLabel: "Arbeitnow",
          sourceJobId: item.slug || url,
          title,
          company: item.company_name,
          location,
          url,
          applyHint: `${url.replace(/\/$/, "")}/apply`,
          description: item.description,
          postedAt: item.created_at,
          remote: item.remote === true,
          explicitType,
          needsResolution: true,
          sourcePriority: 10,
        }));
        stats.candidates += 1;
      }
      if (!payload.links?.next) break;
    }
  } catch (error) {
    stats.issues.push(`Feed error: ${errorMessage(error)}`);
    return { jobs, stats: finishStats(stats, startedAt, { hadFailure: true }) };
  }
  return { jobs, stats: finishStats(stats, startedAt) };
}

async function fetchGreenhouse(sourceConfig, ctx) {
  const startedAt = Date.now();
  const stats = newStats("greenhouse", "Greenhouse");
  const jobs = [];
  let boardFailures = 0;
  const entries = Object.entries(sourceConfig.companies ?? {});

  await mapLimit(entries, 4, async ([board, companyName]) => {
    try {
      const payload = await getJson(GREENHOUSE_LIST_URL.replace("{board}", encodeURIComponent(board)), ctx.http);
      const items = Array.isArray(payload.jobs) ? payload.jobs : [];
      stats.fetched += items.length;
      for (const item of items) {
        const title = collapseWhitespace(item.title);
        const location = collapseWhitespace(item.location?.name);
        const remote = /remote|home[- ]?office|work from home|worldwide|anywhere/i.test(location);
        if (!ctx.titleMatcher(title)) continue;
        if (!ctx.locationMatcher({ location, remote })) continue;
        const jobId = String(item.id ?? "");
        if (!jobId) continue;
        jobs.push(makeJobRecord({
          source: "greenhouse",
          sourceLabel: "Greenhouse",
          sourceJobId: `${board}:${jobId}`,
          title,
          company: companyName || item.company_name || board,
          location: location || (remote ? "Remote" : ""),
          url: item.absolute_url,
          description: "",
          postedAt: item.first_published || item.updated_at,
          remote,
          ats: { type: "greenhouse", board, id: jobId },
          sourcePriority: 30,
        }));
        stats.candidates += 1;
      }
    } catch (error) {
      boardFailures += 1;
      stats.issues.push(`${companyName || board}: ${errorMessage(error)}`);
    }
  });

  if (boardFailures === entries.length && entries.length) stats.fetched = 0;
  return { jobs, stats: finishStats(stats, startedAt, { hadFailure: boardFailures > 0 }) };
}

async function fetchAshby(sourceConfig, ctx) {
  const startedAt = Date.now();
  const stats = newStats("ashby", "Ashby");
  const jobs = [];
  let boardFailures = 0;
  const entries = Object.entries(sourceConfig.companies ?? {});

  await mapLimit(entries, 3, async ([org, companyName]) => {
    try {
      const payload = await getJson(ASHBY_URL.replace("{org}", encodeURIComponent(org)), ctx.http);
      const items = Array.isArray(payload.jobs) ? payload.jobs : [];
      stats.fetched += items.length;
      for (const item of items) {
        if (item.isListed === false) continue;
        const secondary = (item.secondaryLocations ?? [])
          .map((entry) => collapseWhitespace(entry?.location))
          .filter(Boolean);
        const location = [collapseWhitespace(item.location), ...secondary].filter(Boolean).join("; ");
        const remote = item.isRemote === true || /remote/i.test(location);
        const title = collapseWhitespace(item.title);
        if (!ctx.titleMatcher(title)) continue;
        if (!ctx.locationMatcher({ location, remote })) continue;
        jobs.push(makeJobRecord({
          source: "ashby",
          sourceLabel: "Ashby",
          sourceJobId: item.id || item.jobUrl,
          title,
          company: companyName || org,
          location,
          url: item.jobUrl,
          description: item.descriptionPlain || stripHtml(item.descriptionHtml),
          postedAt: item.publishedAt,
          remote: item.isRemote === true,
          workplace: item.workplaceType,
          explicitType: item.employmentType,
          ats: { type: "ashby", org, id: String(item.id ?? "") },
          sourcePriority: 30,
        }));
        stats.candidates += 1;
      }
    } catch (error) {
      boardFailures += 1;
      stats.issues.push(`${companyName || org}: ${errorMessage(error)}`);
    }
  });

  if (boardFailures === entries.length && entries.length) stats.fetched = 0;
  return { jobs, stats: finishStats(stats, startedAt, { hadFailure: boardFailures > 0 }) };
}

function smartRecruitersDescription(detail) {
  const sections = detail?.jobAd?.sections ?? {};
  const parts = [];
  for (const key of ["jobDescription", "qualifications", "additionalInformation"]) {
    const section = sections[key] ?? {};
    const text = normalizeDescription(section.text);
    if (text) parts.push(`${section.title ? `${section.title}\n` : ""}${text}`.trim());
  }
  return parts.join("\n\n");
}

async function fetchSmartRecruiters(sourceConfig, ctx) {
  const startedAt = Date.now();
  const stats = newStats("smartrecruiters", "SmartRecruiters");
  const jobs = [];
  const entries = Object.entries(sourceConfig.companies ?? {});
  const queries = Array.isArray(sourceConfig.queries) && sourceConfig.queries.length
    ? sourceConfig.queries
    : [""];
  const maxPerQuery = Math.max(1, Number(sourceConfig.maxPerQuery ?? 100));
  let companyFailures = 0;
  let detailFailures = 0;

  await mapLimit(entries, 2, async ([company, companyName]) => {
    const seen = new Set();
    const matched = new Map();
    try {
      for (const query of queries) {
        let offset = 0;
        while (offset < maxPerQuery) {
          const limit = Math.min(100, maxPerQuery - offset);
          const params = new URLSearchParams({
            limit: String(limit),
            offset: String(offset),
          });
          if (sourceConfig.country) params.set("country", sourceConfig.country);
          if (query) params.set("q", query);
          const payload = await getJson(
            `${SMARTRECRUITERS_URL.replace("{company}", encodeURIComponent(company))}?${params}`,
            ctx.http,
          );
          const items = Array.isArray(payload.content) ? payload.content : [];
          for (const item of items) {
            if (!item?.id || seen.has(item.id)) continue;
            seen.add(item.id);
            stats.fetched += 1;
            const title = collapseWhitespace(item.name);
            const location = collapseWhitespace(item.location?.fullLocation);
            const remote = item.location?.remote === true;
            if (!ctx.titleMatcher(title)) continue;
            if (!ctx.locationMatcher({ location, remote })) continue;
            matched.set(item.id, item);
          }
          offset += limit;
          if (!items.length || offset >= Number(payload.totalFound ?? 0)) break;
        }
      }

      const details = await mapLimit([...matched.values()], 4, async (item) => {
        try {
          const detail = await getJson(item.ref, ctx.http);
          return { item, detail };
        } catch (error) {
          detailFailures += 1;
          stats.issues.push(`${companyName}/${item.id}: detail fetch failed (${errorMessage(error)})`);
          return null;
        }
      });

      for (const entry of details) {
        if (!entry) continue;
        const { item, detail } = entry;
        const title = collapseWhitespace(item.name);
        const location = collapseWhitespace(item.location?.fullLocation || detail.location?.fullLocation);
        const remote = item.location?.remote === true;
        const hybrids = item.location?.hybrid === true;
        const url = detail.postingUrl || `https://jobs.smartrecruiters.com/${company}/${item.id}`;
        jobs.push(makeJobRecord({
          source: "smartrecruiters",
          sourceLabel: "SmartRecruiters",
          sourceJobId: `${company}:${item.id}`,
          title,
          company: item.company?.name || companyName || company,
          location,
          url,
          description: smartRecruitersDescription(detail),
          postedAt: item.releasedDate,
          remote,
          workplace: remote ? "Remote" : hybrids ? "Hybrid" : "On-site",
          explicitType: item.typeOfEmployment?.label,
          ats: { type: "smartrecruiters", company, id: String(item.id) },
          sourcePriority: 30,
        }));
        stats.candidates += 1;
      }
    } catch (error) {
      companyFailures += 1;
      stats.issues.push(`${companyName || company}: ${errorMessage(error)}`);
    }
  });

  if (companyFailures === entries.length && entries.length) stats.fetched = 0;
  return {
    jobs,
    stats: finishStats(stats, startedAt, { hadFailure: companyFailures > 0 || detailFailures > 0 }),
  };
}

export async function fetchSources(sourceConfig, ctx) {
  const runners = {
    arbeitnow: fetchArbeitnow,
    greenhouse: fetchGreenhouse,
    ashby: fetchAshby,
    smartrecruiters: fetchSmartRecruiters,
  };
  // Object.entries does not carry the source id; collect it explicitly so a source
  // named "id" can never collide with a company slug.
  const entries = Object.keys(sourceConfig)
    .filter((id) => sourceConfig[id]?.enabled && runners[id])
    .map((id) => [id, sourceConfig[id]]);

  const settled = await Promise.allSettled(entries.map(async ([id, config]) => {
    const result = await runners[id](config, ctx);
    result.stats.id = id;
    return result;
  }));

  const jobs = [];
  const stats = [];
  for (const [index, result] of settled.entries()) {
    const id = entries[index][0];
    if (result.status === "fulfilled") {
      jobs.push(...result.value.jobs);
      stats.push(result.value.stats);
    } else {
      stats.push({
        id,
        label: id[0].toUpperCase() + id.slice(1),
        status: "failed",
        fetched: 0,
        candidates: 0,
        issues: [errorMessage(result.reason)],
        durationMs: 0,
      });
    }
  }
  return { jobs, stats };
}
