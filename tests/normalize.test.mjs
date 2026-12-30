import test from "node:test";
import assert from "node:assert/strict";

import {
  canonicalCompany,
  canonicalTitle,
  decodeEntities,
  detectEmploymentType,
  makeId,
  primaryCity,
  stripHtml,
  toIso,
} from "../src/normalize.mjs";

test("HTML fragments become readable text and entities are decoded", () => {
  const html = "&lt;p&gt;Build &amp;amp; ship &lt;strong&gt;ML&lt;/strong&gt; systems.&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Kubernetes&lt;/li&gt;&lt;li&gt;Python&lt;/li&gt;&lt;/ul&gt;";
  const text = stripHtml(html);
  assert.match(text, /Build & ship ML systems\./);
  assert.match(text, /- Kubernetes/);
  assert.match(text, /- Python/);
  assert.equal(decodeEntities("&#x41;&#66;&nbsp;&quot;"), 'AB "');
});

test("timestamps normalize seconds, milliseconds and ISO strings", () => {
  assert.equal(toIso(1_700_000_000), "2023-11-14T22:13:20.000Z");
  assert.equal(toIso(1_700_000_000_000), "2023-11-14T22:13:20.000Z");
  assert.equal(toIso("2026-12-30T01:00:00Z"), "2026-12-30T01:00:00.000Z");
  assert.equal(toIso("not a date"), null);
});

test("IDs are deterministic and depend on their parts", () => {
  assert.equal(makeId("source", "1"), makeId("source", "1"));
  assert.notEqual(makeId("source", "1"), makeId("source", "2"));
});

test("company, title and city keys strip presentation noise", () => {
  assert.equal(canonicalCompany("Bosch Group GmbH"), "bosch");
  assert.equal(canonicalTitle("Working Student (m/f/d) – Data Platform"), "working student data platform");
  assert.equal(primaryCity("Berlin, Berlin, Germany"), "berlin");
});

test("employment type recognizes student, internship and full-time roles", () => {
  assert.equal(detectEmploymentType("Working Student Data Platform", "", ""), "Working student");
  assert.equal(detectEmploymentType("Master Thesis - LLM Agents", "", ""), "Thesis");
  assert.equal(detectEmploymentType("Engineering Intern", "", ""), "Internship");
  assert.equal(detectEmploymentType("MLOps Engineer", "Full-time", ""), "Full-time");
  assert.equal(detectEmploymentType("Platform Engineer", "Permanent", ""), "Not specified");
});
