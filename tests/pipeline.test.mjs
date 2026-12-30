import test from "node:test";
import assert from "node:assert/strict";

import { dedupeJobs } from "../src/pipeline.mjs";

function record(overrides) {
  return {
    id: Math.random().toString(36).slice(2),
    source: "arbeitnow",
    sourceLabel: "Arbeitnow",
    sourcePriority: 10,
    title: "Working Student Data Platform (m/f/d)",
    company: "Raisin",
    location: "Berlin, Germany",
    url: "https://example.test/listing",
    applyUrl: "https://example.test/listing",
    postedAt: "2026-12-20T00:00:00.000Z",
    needsResolution: true,
    ...overrides,
  };
}

test("an ATS record wins over an aggregator duplicate", () => {
  const platform = record({});
  const direct = record({
    source: "greenhouse",
    sourceLabel: "Greenhouse",
    sourcePriority: 30,
    needsResolution: false,
    ats: { type: "greenhouse", board: "raisin", id: "123" },
    url: "https://job-boards.greenhouse.io/raisin/jobs/123",
    applyUrl: "https://job-boards.greenhouse.io/raisin/jobs/123",
  });
  const result = dedupeJobs([platform, direct]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].source, "greenhouse");
  assert.deepEqual(result.kept[0].alsoSeenOn, ["Arbeitnow"]);
  assert.equal(result.duplicates.length, 1);
});

test("the same ATS id is collapsed even if presentation differs", () => {
  const first = record({
    source: "greenhouse",
    sourcePriority: 30,
    needsResolution: false,
    ats: { type: "greenhouse", board: "acme", id: "77" },
    title: "MLOps Engineer",
  });
  const second = record({
    source: "greenhouse",
    sourcePriority: 30,
    needsResolution: false,
    ats: { type: "greenhouse", board: "acme", id: "77" },
    title: "MLOps Engineer (m/w/d)",
  });
  const result = dedupeJobs([first, second]);
  assert.equal(result.kept.length, 1);
});

test("same title and company in different cities remain distinct", () => {
  const berlin = record({ company: "Acme", title: "MLOps Engineer", location: "Berlin, Germany" });
  const munich = record({ company: "Acme", title: "MLOps Engineer", location: "Munich, Bavaria" });
  const result = dedupeJobs([berlin, munich]);
  assert.equal(result.kept.length, 2);
});
