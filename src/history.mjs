import { parseAtsUrl } from "./verify.mjs";

function atsKey(ats) {
  if (!ats?.type) return "";
  const type = String(ats.type).toLowerCase();
  if (type === "greenhouse") return `ats:greenhouse:${String(ats.board).toLowerCase()}:${ats.id}`;
  if (type === "ashby") return `ats:ashby:${String(ats.org).toLowerCase()}:${ats.id}`;
  if (type === "smartrecruiters") return `ats:smartrecruiters:${String(ats.company).toLowerCase()}:${ats.id}`;
  if (type === "lever") return `ats:lever:${String(ats.org).toLowerCase()}:${ats.id}`;
  if (type === "personio") return `ats:personio:${String(ats.slug).toLowerCase()}:${ats.id}`;
  return "";
}

function urlKey(value) {
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|gh_|lever-|source|ref$)/i.test(key)) url.searchParams.delete(key);
    }
    return `url:${url.origin}${url.pathname}${url.search}`.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Stable identity across runs. Prefer an ATS job id, then the resolved apply URL,
 * then the source's own listing id. `historyKey` is persisted on every output row
 * so the browser and the scheduler can attach Saved/Applied/Ignored state to it.
 */
export function historyKeyFor(job) {
  if (job.historyKey) return job.historyKey;
  if (job.ats) {
    const key = atsKey(job.ats);
    if (key) return key;
  }
  // Old snapshots do not retain the `ats` object. Recover the stable key from
  // the source ids written by the employer-feed connectors before falling back
  // to the public apply URL (which some employers brand with their own domain).
  if (job.source === "greenhouse" && typeof job.sourceJobId === "string" && job.sourceJobId.includes(":")) {
    const [board, id] = job.sourceJobId.split(":", 2);
    if (board && id) return atsKey({ type: "greenhouse", board, id });
  }
  if (job.source === "smartrecruiters" && typeof job.sourceJobId === "string" && job.sourceJobId.includes(":")) {
    const [company, id] = job.sourceJobId.split(":", 2);
    if (company && id) return atsKey({ type: "smartrecruiters", company, id });
  }
  const parsed = parseAtsUrl(job.applyUrl || job.url);
  if (parsed) {
    const key = atsKey(parsed);
    if (key) return key;
  }
  if (job.source && job.sourceJobId) return `source:${job.source}:${job.sourceJobId}`;
  const fallback = urlKey(job.applyUrl || job.url);
  if (fallback) return fallback;
  return `id:${job.id}`;
}

export function dedupeByHistoryKey(items) {
  const statusRank = { verified_live: 3, unverified: 2, stale: 1 };
  const ordered = [...items].sort((a, b) => {
    const rankDifference = (statusRank[a.verification?.status] ?? 0) - (statusRank[b.verification?.status] ?? 0);
    if (rankDifference) return -rankDifference;
    const aTime = a.postedAt ? new Date(a.postedAt).getTime() : 0;
    const bTime = b.postedAt ? new Date(b.postedAt).getTime() : 0;
    return bTime - aTime;
  });
  const kept = [];
  const seen = new Set();
  const duplicates = [];
  for (const item of ordered) {
    const key = historyKeyFor(item);
    if (seen.has(key)) {
      duplicates.push({ historyKey: key, title: item.title, company: item.company });
      continue;
    }
    seen.add(key);
    kept.push(item);
  }
  return { kept, duplicates };
}

/**
 * Add per-run history metadata and return the next persisted history file.
 *
 * - `newSinceLastRun` is true when the stable key was absent from the immediately
 *   previous successful crawl, even if it had been seen earlier.
 * - `isFirstSeen` is true only when the key has never appeared in any prior crawl.
 */
export function annotateHistory(items, previous = null, now = new Date()) {
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const previousEntries = previous?.entries ?? {};
  const previousRunAt = previous?.updatedAt ?? previous?.generatedAt ?? null;
  const previousKeys = new Set(
    previousRunAt
      ? Object.entries(previousEntries).filter(([, entry]) => entry.lastRunAt === previousRunAt).map(([key]) => key)
      : [],
  );
  const entries = { ...previousEntries };
  const counts = { newSinceLastRun: 0, seenSinceLastRun: 0, firstSeen: 0 };

  const annotated = items.map((item) => {
    const historyKey = historyKeyFor(item);
    const before = previousEntries[historyKey];
    const isFirstSeen = !before;
    const newSinceLastRun = !previousKeys.has(historyKey);
    const firstSeenAt = before?.firstSeenAt ?? nowIso;
    const seenCount = Number(before?.seenCount ?? 0) + 1;
    entries[historyKey] = {
      firstSeenAt,
      lastSeenAt: nowIso,
      lastRunAt: nowIso,
      seenCount,
    };
    if (newSinceLastRun) counts.newSinceLastRun += 1;
    else counts.seenSinceLastRun += 1;
    if (isFirstSeen) counts.firstSeen += 1;
    return {
      ...item,
      historyKey,
      firstSeenAt,
      lastSeenAt: nowIso,
      seenCount,
      isFirstSeen,
      newSinceLastRun,
    };
  });

  const sortedEntries = Object.fromEntries(
    Object.entries(entries).sort(([left], [right]) => left.localeCompare(right)),
  );
  return {
    items: annotated,
    counts,
    history: {
      schemaVersion: 1,
      updatedAt: nowIso,
      entries: sortedEntries,
    },
  };
}

/**
 * Bootstrap history from the previous jobs.json when upgrading an older repo that
 * predates history.json. The previous snapshot counts as one prior successful run.
 */
export function historyFromSnapshot(snapshot) {
  const generatedAt = snapshot?.generatedAt;
  if (!generatedAt) return null;
  const items = [...(snapshot.jobs ?? []), ...(snapshot.removed ?? []), ...(snapshot.unverified ?? [])];
  const entries = {};
  for (const item of items) {
    const key = historyKeyFor(item);
    if (!entries[key]) {
      entries[key] = {
        firstSeenAt: item.firstSeenAt ?? generatedAt,
        lastSeenAt: item.lastSeenAt ?? generatedAt,
        lastRunAt: generatedAt,
        seenCount: Number(item.seenCount ?? 1),
      };
    }
  }
  return {
    schemaVersion: 1,
    updatedAt: generatedAt,
    entries: Object.fromEntries(Object.entries(entries).sort(([left], [right]) => left.localeCompare(right))),
  };
}
