import { jobTitleEligible, locationEligible } from "../public/radar.mjs";

export function titleEligible(title, profile) {
  return jobTitleEligible(title, profile);
}

export function jobLocationEligible(job, profile) {
  return locationEligible(job, profile);
}

export function filterCandidates(jobs, profile) {
  const counts = { title: 0, location: 0, kept: 0 };
  const kept = [];
  for (const job of jobs) {
    if (!titleEligible(job.title, profile)) {
      counts.title += 1;
      continue;
    }
    if (!jobLocationEligible(job, profile)) {
      counts.location += 1;
      continue;
    }
    counts.kept += 1;
    kept.push(job);
  }
  return { kept, counts };
}
