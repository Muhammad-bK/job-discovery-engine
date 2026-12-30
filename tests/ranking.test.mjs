import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  germanRequired,
  hasTerm,
  jobTitleEligible,
  locationEligible,
  locationScore,
  normalizeText,
  rankJobs,
  scoreJob,
  seniorityFromTitle,
} from "../public/radar.mjs";

const profile = JSON.parse(readFileSync(new URL("../public/data/profile.json", import.meta.url), "utf8"));
const NOW = new Date("2026-12-30T00:00:00.000Z");

function job(overrides = {}) {
  return {
    id: "test-job",
    title: "MLOps Engineer - Kubernetes & Python",
    company: "Example GmbH",
    location: "Munich, Bavaria, Germany",
    postedAt: "2026-12-20T00:00:00.000Z",
    description: [
      "Build the ML platform on Kubernetes and Helm with GitHub Actions CI/CD on Linux.",
      "Own model deployment, MLflow, Python, PyTorch and LLM inference workloads.",
      "Use Terraform, Docker, Argo CD, OAuth and PostgreSQL. German is a plus, English required.",
      "Work with a distributed team for 3+ years of professional experience.",
    ].join(" "),
    ...overrides,
  };
}

test("term matching uses word boundaries for short terms", () => {
  assert.equal(hasTerm("AI Engineer", "ai"), true);
  assert.equal(hasTerm("maintain the platform", "ai"), false);
  assert.equal(hasTerm("MLOps & Kubernetes", "mlops"), true);
  assert.equal(hasTerm("node.js backend", "node.js"), true);
});

test("normalization is diacritic-insensitive", () => {
  assert.equal(normalizeText("Nürnberg – Fürth"), "nurnberg furth");
});

test("German is a plus is not treated as a mandatory language requirement", () => {
  assert.equal(germanRequired("German is a plus; English is required for the team."), false);
  assert.equal(germanRequired("Verhandlungssicheres Deutsch wird vorausgesetzt."), true);
  assert.equal(germanRequired("German C1 is required for this role."), true);
});

test("seniority and core location signals are recognized", () => {
  assert.equal(seniorityFromTitle("Working Student MLOps (m/f/d)"), "working-student");
  assert.equal(seniorityFromTitle("Senior Platform Engineer"), "senior");
  assert.equal(locationScore({ location: "Erlangen, Germany" }, profile).score, 100);
  assert.equal(locationScore({ location: "Remote, US" }, profile).score, 25);
  assert.equal(locationEligible({ location: "Remote, Germany" }, profile), true);
  assert.equal(locationEligible({ location: "Remote, US" }, profile), false);
  assert.equal(locationEligible({ location: "All France (remote)" }, profile), false);
  assert.equal(locationEligible({ location: "Remote - Europe" }, profile), true);
  assert.equal(locationEligible({ location: "Berlin, Germany", remote: false }, profile), true);
});

test("title filtering keeps target engineering roles and drops non-target roles", () => {
  assert.equal(jobTitleEligible("Senior MLOps Engineer (m/f/d)", profile), true);
  assert.equal(jobTitleEligible("Working Student Data Platform", profile), true);
  assert.equal(jobTitleEligible("Werkstudent IT-System-Management", profile), true);
  assert.equal(jobTitleEligible("Werkstudent:in Software & KI", profile), true);
  assert.equal(jobTitleEligible("Working Student Operations", profile), false);
  assert.equal(jobTitleEligible("Working Student KYC Operations", profile), false);
  assert.equal(jobTitleEligible("Business Development Manager", profile), false);
});

test("a relevant MLOps job outranks a weakly aligned backend job", () => {
  const strong = scoreJob(job(), profile, NOW);
  const weak = scoreJob(job({
    title: "Junior PHP Developer",
    location: "Berlin, Germany",
    postedAt: "2026-08-01T00:00:00.000Z",
    description: "Maintain a legacy CRUD website. Some HTML and CSS. English required.",
  }), profile, NOW);

  assert.equal(strong.track.id, "mlops-ai");
  assert.ok(strong.score > weak.score, `expected ${strong.score} > ${weak.score}`);
  assert.ok(strong.matchedSkills.includes("Kubernetes"));
  assert.ok(strong.matchedSkills.includes("Python"));
  assert.ok(strong.breakdown.skills > weak.breakdown.skills);
  assert.ok(strong.breakdown.freshness > weak.breakdown.freshness);
});

test("score is the weighted sum of its five published components", () => {
  const scored = scoreJob(job(), profile, NOW);
  const weights = profile.weights;
  const total = weights.skills + weights.role + weights.location + weights.eligibility + weights.freshness;
  const expected = (
    scored.breakdown.skills * weights.skills
    + scored.breakdown.role * weights.role
    + scored.breakdown.location * weights.location
    + scored.breakdown.eligibility * weights.eligibility
    + scored.breakdown.freshness * weights.freshness
  ) / total;
  assert.ok(Math.abs(scored.score - Math.round(expected * 10) / 10) < 0.01);
  assert.equal(scored.verification, undefined);
});

test("German C1 requirement and seniority lower eligibility while being explained", () => {
  const before = scoreJob(job(), profile, NOW);
  const after = scoreJob(job({
    title: "Principal Platform Engineer",
    description: "Verhandlungssicheres Deutsch ist erforderlich. 8+ years of experience required.",
  }), profile, NOW);
  assert.ok(after.breakdown.eligibility < before.breakdown.eligibility);
  assert.ok(after.gaps.some((gap) => /German/i.test(gap)));
  assert.ok(after.gaps.some((gap) => /8\+ years/.test(gap)));
});

test("ranking is stable and assigns dense ranks", () => {
  const jobs = [
    job({ id: "a" }),
    job({ id: "b", title: "Software Engineer - Backend", location: "Berlin, Germany", description: "Node.js, TypeScript, PostgreSQL and REST APIs." }),
    job({ id: "c", title: "MLOps Engineer - Kubernetes & Python", postedAt: "2026-12-28T00:00:00.000Z" }),
  ];
  const first = rankJobs(jobs, profile, NOW);
  const second = rankJobs([...jobs].reverse(), profile, NOW);
  assert.deepEqual(first.map((item) => item.id), second.map((item) => item.id));
  assert.deepEqual(first.map((item) => item.rank), [1, 2, 3]);
  assert.ok(first.every((item) => item.score >= 0 && item.score <= 100));
});
