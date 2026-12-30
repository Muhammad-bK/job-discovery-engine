import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { locationEligible, rankJobs } from "../public/radar.mjs";
import { titleEligible } from "./filters.mjs";
import { annotateHistory, dedupeByHistoryKey, historyFromSnapshot } from "./history.mjs";
import { dedupeJobs, hydrateGreenhouseJobs } from "./pipeline.mjs";
import { fetchSources } from "./sources.mjs";
import { verifyJobs } from "./verify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE_PATH = path.join(ROOT, "public", "data", "profile.json");
const SOURCES_PATH = path.join(ROOT, "config", "sources.json");
const OUTPUT_PATH = path.join(ROOT, "public", "data", "jobs.json");
const HISTORY_PATH = path.join(ROOT, "public", "data", "history.json");
const SCHEMA_VERSION = 1;
const MAX_DESCRIPTION_CHARS = 6000;

function log(message) {
  process.stdout.write(`${message}\n`);
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function publicJob(job) {
  const {
    ats,
    applyHint,
    description,
    feedState,
    needsResolution,
    sourcePriority,
    ...rest
  } = job;
  return {
    ...rest,
    description: String(description ?? "").slice(0, MAX_DESCRIPTION_CHARS),
    descriptionLength: String(description ?? "").length,
  };
}

function listEntry(job) {
  return {
    title: job.title,
    company: job.company,
    location: job.location,
    employmentType: job.employmentType,
    source: job.source,
    sourceLabel: job.sourceLabel,
    sourceUrl: job.url,
    applyUrl: job.applyUrl,
    postedAt: job.postedAt,
    verification: job.verification,
    historyKey: job.historyKey,
    firstSeenAt: job.firstSeenAt,
    lastSeenAt: job.lastSeenAt,
    seenCount: job.seenCount,
    isFirstSeen: job.isFirstSeen,
    newSinceLastRun: job.newSinceLastRun,
  };
}

function countBy(items, keyFn) {
  return items.reduce((counts, item) => {
    const key = keyFn(item);
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
}

async function main() {
  const startedAt = Date.now();
  const profile = JSON.parse(await readFile(PROFILE_PATH, "utf8"));
  const config = JSON.parse(await readFile(SOURCES_PATH, "utf8"));
  const now = new Date();
  const previousHistoryFile = await readJsonIfExists(HISTORY_PATH);
  const previousSnapshot = previousHistoryFile ? null : await readJsonIfExists(OUTPUT_PATH);
  const previousHistory = previousHistoryFile ?? historyFromSnapshot(previousSnapshot);
  if (previousHistory) {
    log(`Loaded ${Object.keys(previousHistory.entries ?? {}).length} known jobs from ${previousHistoryFile ? "history.json" : "the previous snapshot"}.`);
  } else {
    log("No previous history found; this crawl establishes the initial baseline.");
  }
  const http = {
    userAgent: config.userAgent ?? "job-radar/1.0",
    timeoutMs: Number(config.requestTimeoutMs ?? 25_000),
    retries: 3,
  };
  const ctx = {
    profile,
    http,
    verificationConcurrency: Number(config.verificationConcurrency ?? 4),
    platformPacingMs: Number(config.platformPacingMs ?? 0),
    titleMatcher: (title) => titleEligible(title, profile),
    locationMatcher: (candidate) => locationEligible(candidate, profile),
  };

  log(`Job Radar crawl started at ${now.toISOString()}`);
  const { jobs: rawJobs, stats: sourceStats } = await fetchSources(config.sources, ctx);
  for (const source of sourceStats) {
    log(`  ${source.label}: ${source.status}; fetched ${source.fetched}; candidates ${source.candidates}; ${source.durationMs} ms`);
    for (const issue of source.issues.slice(0, 6)) log(`    issue: ${issue}`);
    if (source.issues.length > 6) log(`    … ${source.issues.length - 6} more issue(s)`);
  }
  log(`Connectors returned ${rawJobs.length} candidates after title/location screening, across ${sourceStats.length} sources.`);

  const deduped = dedupeJobs(rawJobs);
  log(`Dedupe removed ${deduped.duplicates.length}; ${deduped.kept.length} unique vacancies remain.`);

  const hydrated = await hydrateGreenhouseJobs(deduped.kept, ctx);
  log(`Greenhouse detail hydration: ${hydrated.hydrated} succeeded, ${hydrated.failed} failed/removed.`);

  const verified = await verifyJobs(hydrated.jobs, ctx);
  const verificationDeduped = dedupeByHistoryKey(verified);
  if (verificationDeduped.duplicates.length) {
    log(`A further ${verificationDeduped.duplicates.length} duplicate(s) were collapsed after resolving employer URLs.`);
  }
  const historyResult = annotateHistory(verificationDeduped.kept, previousHistory, now);
  const annotated = historyResult.items;
  const live = annotated.filter((job) => job.verification?.status === "verified_live");
  const stale = annotated.filter((job) => job.verification?.status === "stale");
  const unverified = annotated.filter((job) => !["verified_live", "stale"].includes(job.verification?.status));
  const newLive = live.filter((job) => job.newSinceLastRun).length;
  const firstSeenLive = live.filter((job) => job.isFirstSeen).length;
  log(`Employer-side verification: ${live.length} live, ${stale.length} stale/closed, ${unverified.length} could not be confirmed.`);
  log(`Incremental history: ${newLive} live role${newLive === 1 ? "" : "s"} new since the previous fetch (${firstSeenLive} first seen ever); ${live.length - newLive} seen before.`);

  if (!live.length) {
    throw new Error("No employer-verified live jobs were found; keeping the previously published data file untouched.");
  }

  const ranked = rankJobs(live, profile, now);
  const maxJobs = Math.max(1, Number(config.maxJobs ?? 80));
  const published = ranked.slice(0, maxJobs);

  const output = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    profileId: profile.id,
    profileName: profile.name,
    durationMs: Date.now() - startedAt,
    stats: {
      rawRowsScanned: sourceStats.reduce((sum, source) => sum + source.fetched, 0),
      candidatesAfterSourceFilters: rawJobs.length,
      uniqueVacancies: deduped.kept.length,
      duplicatesCollapsed: deduped.duplicates.length,
      duplicatesAfterVerification: verificationDeduped.duplicates.length,
      greenhouseHydrated: hydrated.hydrated,
      greenhouseHydrationFailed: hydrated.failed,
      verifiedLive: live.length,
      newLiveSinceLastRun: newLive,
      seenLiveSinceLastRun: live.length - newLive,
      firstSeenLive,
      historyEntries: Object.keys(historyResult.history.entries).length,
      staleRemoved: stale.length,
      unverified: unverified.length,
      ranked: ranked.length,
      published: published.length,
      trimmedAfterRanking: Math.max(0, ranked.length - published.length),
      verificationMethods: countBy(live, (job) => job.verification.method),
      sources: sourceStats,
    },
    jobs: published.map(publicJob),
    removed: stale
      .map((job) => ({ ...listEntry(job), removalReason: job.verification.reason }))
      .sort((a, b) => `${a.company} ${a.title}`.localeCompare(`${b.company} ${b.title}`)),
    unverified: unverified
      .map(listEntry)
      .sort((a, b) => `${a.company} ${a.title}`.localeCompare(`${b.company} ${b.title}`)),
    duplicates: deduped.duplicates.slice(0, 80),
  };

  await writeFile(OUTPUT_PATH, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  await writeFile(HISTORY_PATH, `${JSON.stringify(historyResult.history, null, 2)}\n`, "utf8");
  log(`Published ${published.length} ranked jobs, ${stale.length} removals, ${unverified.length} unverified to ${path.relative(ROOT, OUTPUT_PATH)}.`);
  log(`Updated ${Object.keys(historyResult.history.entries).length} history entries in ${path.relative(ROOT, HISTORY_PATH)}.`);
  log("Top 10:");
  for (const job of published.slice(0, 10)) {
    log(`  #${String(job.rank).padStart(2)} ${job.score.toFixed(1)}  ${job.company} — ${job.title} (${job.location || "location n/a"}) [${job.verification.method}]`);
  }
  if (stale.length) {
    log("Stale listings blocked by the employer-side check:");
    for (const job of stale.slice(0, 10)) log(`  ${job.company} — ${job.title}: ${job.verification.reason}`);
  }
}

main().catch((error) => {
  console.error(`Crawl failed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exitCode = 1;
});
