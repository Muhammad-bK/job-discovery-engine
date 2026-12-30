import test from "node:test";
import assert from "node:assert/strict";

import {
  annotateHistory,
  dedupeByHistoryKey,
  historyFromSnapshot,
  historyKeyFor,
} from "../src/history.mjs";

function job(overrides = {}) {
  return {
    id: "job-1",
    title: "MLOps Engineer",
    company: "Acme",
    source: "greenhouse",
    sourceJobId: "acme:1",
    ats: { type: "greenhouse", board: "acme", id: "1" },
    applyUrl: "https://job-boards.greenhouse.io/acme/jobs/1",
    url: "https://job-boards.greenhouse.io/acme/jobs/1",
    verification: { status: "verified_live" },
    ...overrides,
  };
}

test("history keys prefer the stable ATS identity", () => {
  assert.equal(historyKeyFor(job()), "ats:greenhouse:acme:1");
  assert.equal(
    historyKeyFor(job({
      ats: null,
      source: "arbeitnow",
      applyUrl: "https://jobs.ashbyhq.com/Clipbook/abc-123/application?utm_source=arbeitnow.com",
    })),
    "ats:ashby:clipbook:abc-123",
  );
  assert.equal(historyKeyFor(job({ ats: null, source: "arbeitnow", sourceJobId: "slug-1", applyUrl: "https://join.com/companies/acme/123" })), "source:arbeitnow:slug-1");
});

test("annotateHistory marks new, returning and previously seen jobs correctly", () => {
  const previousAt = "2026-12-29T05:00:00.000Z";
  const olderAt = "2026-12-28T05:00:00.000Z";
  const now = new Date("2026-12-30T05:00:00.000Z");
  const previous = {
    schemaVersion: 1,
    updatedAt: previousAt,
    entries: {
      "ats:greenhouse:acme:1": { firstSeenAt: previousAt, lastSeenAt: previousAt, lastRunAt: previousAt, seenCount: 1 },
      "ats:greenhouse:acme:2": { firstSeenAt: previousAt, lastSeenAt: previousAt, lastRunAt: previousAt, seenCount: 1 },
      "ats:greenhouse:acme:3": { firstSeenAt: olderAt, lastSeenAt: olderAt, lastRunAt: olderAt, seenCount: 4 },
    },
  };
  const items = [
    job({ id: "a" }),
    job({ id: "c", ats: { type: "greenhouse", board: "acme", id: "3" }, title: "Returning MLOps Engineer" }),
    job({ id: "d", ats: { type: "greenhouse", board: "acme", id: "4" }, title: "Brand New Job" }),
  ];
  const result = annotateHistory(items, previous, now);
  const byId = Object.fromEntries(result.items.map((item) => [item.id, item]));

  assert.equal(byId.a.newSinceLastRun, false);
  assert.equal(byId.a.isFirstSeen, false);
  assert.equal(byId.a.seenCount, 2);
  assert.equal(byId.a.firstSeenAt, previousAt);

  assert.equal(byId.c.newSinceLastRun, true, "absent from the immediately previous run");
  assert.equal(byId.c.isFirstSeen, false, "but present in older history");
  assert.equal(byId.c.seenCount, 5);
  assert.equal(byId.c.firstSeenAt, olderAt);

  assert.equal(byId.d.newSinceLastRun, true);
  assert.equal(byId.d.isFirstSeen, true);
  assert.equal(byId.d.seenCount, 1);
  assert.equal(byId.d.firstSeenAt, now.toISOString());
  assert.equal(result.counts.newSinceLastRun, 2);
  assert.equal(result.counts.seenSinceLastRun, 1);
  assert.equal(result.counts.firstSeen, 1);
  assert.equal(result.history.entries["ats:greenhouse:acme:2"].lastRunAt, previousAt, "unseen entries remain in history");
});

test("a previous snapshot bootstraps history so existing jobs are not all new", () => {
  const snapshot = {
    generatedAt: "2026-12-30T01:00:00.000Z",
    jobs: [job({ id: "old" })],
    removed: [],
    unverified: [],
  };
  const history = historyFromSnapshot(snapshot);
  assert.equal(history.updatedAt, snapshot.generatedAt);
  assert.deepEqual(Object.keys(history.entries), ["ats:greenhouse:acme:1"]);
  const result = annotateHistory([job({ id: "old-again" })], history, new Date("2026-12-30T02:00:00.000Z"));
  assert.equal(result.items[0].newSinceLastRun, false);
  assert.equal(result.items[0].firstSeenAt, snapshot.generatedAt);
});

test("dedupeByHistoryKey prefers a live representation over an unverified one", () => {
  const live = job({ id: "live", verification: { status: "verified_live" } });
  const unverified = job({ id: "unverified", verification: { status: "unverified" } });
  const result = dedupeByHistoryKey([unverified, live]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].id, "live");
  assert.equal(result.duplicates.length, 1);
});
