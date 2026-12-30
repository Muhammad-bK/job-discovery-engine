import test from "node:test";
import assert from "node:assert/strict";

import { followRedirects } from "../src/http.mjs";
import { parseAtsUrl, verifyJob } from "../src/verify.mjs";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function htmlResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html", ...headers },
  });
}

test("known ATS URLs are parsed into employer-side API checks", () => {
  const greenhouse = parseAtsUrl("https://job-boards.eu.greenhouse.io/raisin/jobs/5075013101?utm_source=arbeitnow.com");
  assert.deepEqual(
    { type: greenhouse.type, board: greenhouse.board, id: greenhouse.id },
    { type: "greenhouse", board: "raisin", id: "5075013101" },
  );
  assert.match(greenhouse.apiUrl, /boards-api\.greenhouse\.io\/v1\/boards\/raisin\/jobs\/5075013101$/);
  assert.equal(parseAtsUrl("https://jobs.ashbyhq.com/n8n/92208273-951b-4388-935b-037624fe1725").type, "ashby");
  assert.equal(parseAtsUrl("https://jobs.smartrecruiters.com/BoschGroup/744000168506333-engineer").type, "smartrecruiters");
  assert.equal(parseAtsUrl("https://jobs.lever.co/acme/1234-5678").type, "lever");
  assert.equal(parseAtsUrl("https://acme.jobs.personio.de/job/12345").type, "personio");
  assert.equal(parseAtsUrl("https://example.com/careers/123"), null);
});

test("an aggregator apply link that redirects to a live Greenhouse job is verified at the employer", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, redirect: options.redirect });
    if (url.endsWith("/apply")) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://job-boards.greenhouse.io/acme/jobs/123" },
      });
    }
    if (url.includes("boards-api.greenhouse.io/v1/boards/acme/jobs/123")) {
      return jsonResponse({ id: 123, title: "MLOps Engineer" });
    }
    return htmlResponse("not found", 404);
  };

  const job = {
    id: "platform-job",
    title: "MLOps Engineer",
    company: "Acme",
    location: "Berlin, Germany",
    source: "arbeitnow",
    sourceLabel: "Arbeitnow",
    sourcePriority: 10,
    needsResolution: true,
    url: "https://www.arbeitnow.com/jobs/companies/acme/mlops-engineer-123",
    applyUrl: "https://www.arbeitnow.com/jobs/companies/acme/mlops-engineer-123",
    applyHint: "https://www.arbeitnow.com/jobs/companies/acme/mlops-engineer-123/apply",
  };
  const ctx = { http: { fetchImpl, retries: 0, timeoutMs: 1000, userAgent: "test" }, cache: new Map() };
  const result = await verifyJob(job, ctx);

  assert.equal(result.verification.status, "verified_live");
  assert.equal(result.verification.method, "ats_api");
  assert.equal(result.applyUrl, "https://job-boards.greenhouse.io/acme/jobs/123");
  assert.ok(calls.some((call) => call.redirect === "manual"));
});

test("an aggregator apply link redirecting to a 404 ATS job is marked stale", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/apply")) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://job-boards.greenhouse.io/acme/jobs/999" },
      });
    }
    return jsonResponse({ status: 404, error: "Job not found" }, 404);
  };
  const job = {
    id: "stale-job",
    title: "Platform Engineer",
    company: "Acme",
    location: "Berlin, Germany",
    source: "arbeitnow",
    sourceLabel: "Arbeitnow",
    sourcePriority: 10,
    needsResolution: true,
    url: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-999",
    applyUrl: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-999",
    applyHint: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-999/apply",
  };
  const ctx = { http: { fetchImpl, retries: 0, timeoutMs: 1000, userAgent: "test" }, cache: new Map() };
  const result = await verifyJob(job, ctx);
  assert.equal(result.verification.status, "stale");
  assert.equal(result.verification.method, "ats_api");
});

test("an apply link that stays on the aggregator is not presented as employer-verified", async () => {
  const fetchImpl = async (url) => {
    return htmlResponse("<html><body>Apply for this job. Submit your application.</body></html>");
  };
  const job = {
    id: "platform-only",
    title: "Platform Engineer",
    company: "Acme",
    location: "Berlin, Germany",
    source: "arbeitnow",
    sourceLabel: "Arbeitnow",
    sourcePriority: 10,
    needsResolution: true,
    url: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-1",
    applyUrl: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-1",
    applyHint: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-1/apply",
  };
  const ctx = { http: { fetchImpl, retries: 0, timeoutMs: 1000, userAgent: "test" }, cache: new Map() };
  const result = await verifyJob(job, ctx);
  assert.equal(result.verification.status, "unverified");
  assert.equal(result.verification.method, "platform_only");
});

test("an employer page with a closure message is marked stale", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/apply")) {
      return new Response(null, { status: 302, headers: { location: "https://careers.acme.test/jobs/platform-engineer" } });
    }
    return htmlResponse("<html><body><h1>Platform Engineer</h1><p>We are no longer accepting applications for this position.</p></body></html>");
  };
  const job = {
    id: "closed-page",
    title: "Platform Engineer",
    company: "Acme",
    location: "Berlin, Germany",
    source: "arbeitnow",
    sourceLabel: "Arbeitnow",
    sourcePriority: 10,
    needsResolution: true,
    url: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-2",
    applyUrl: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-2",
    applyHint: "https://www.arbeitnow.com/jobs/companies/acme/platform-engineer-2/apply",
  };
  const ctx = { http: { fetchImpl, retries: 0, timeoutMs: 1000, userAgent: "test" }, cache: new Map() };
  const result = await verifyJob(job, ctx);
  assert.equal(result.verification.status, "stale");
  assert.equal(result.verification.method, "page_marker");
});

test("manual redirect following reports hops and final URL", async () => {
  const fetchImpl = async (url) => {
    if (url === "https://a.test/start") {
      return new Response(null, { status: 302, headers: { location: "https://b.test/final" } });
    }
    return htmlResponse("<h1>Final</h1>");
  };
  const result = await followRedirects("https://a.test/start", {
    fetchImpl,
    retries: 0,
    timeoutMs: 1000,
    userAgent: "test",
  });
  assert.equal(result.status, 200);
  assert.equal(result.url, "https://b.test/final");
  assert.equal(result.hops.length, 2);
});
