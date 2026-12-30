/**
 * Shared, dependency-free ranking logic.
 *
 * The same module runs in the crawler (Node) and in the static browser app, so a
 * displayed score can always be reproduced from the published job and profile data.
 * It deliberately uses only deterministic keyword and rule evidence: no LLM call,
 * no candidate data leaves the browser, and every component is explainable.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9+#./-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function hasTerm(text, term) {
  const haystack = normalizeText(text);
  const needle = normalizeText(term);
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = /^[a-z0-9]/.test(needle) ? "(?<![a-z0-9])" : "";
  const end = /[a-z0-9]$/.test(needle) ? "(?![a-z0-9])" : "";
  return new RegExp(`${start}${escaped}${end}`).test(haystack);
}

function hasAny(text, terms) {
  return (terms ?? []).some((term) => hasTerm(text, term));
}

function clamp(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value));
}

function rounded(value) {
  return Math.round(value * 10) / 10;
}

function uniqueBy(items, key) {
  const seen = new Set();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function formatNumber(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

export function detectTrack(title, description, profile) {
  const titleText = normalizeText(title);
  const bodyText = normalizeText(`${title} ${description ?? ""}`);
  const hits = [];

  for (const track of profile.targetTracks ?? []) {
    const titleHit = (track.keywords ?? []).some((keyword) => hasTerm(titleText, keyword));
    const bodyHit = (track.keywords ?? []).some((keyword) => hasTerm(bodyText, keyword));
    if (titleHit || bodyHit) {
      hits.push({
        id: track.id,
        label: track.label,
        weight: track.weight,
        confidence: titleHit ? "title" : "description",
        score: track.weight * (titleHit ? 1 : 0.78),
      });
    }
  }

  hits.sort((a, b) => b.score - a.score || b.weight - a.weight);
  const best = hits[0] ?? null;
  return best ? { ...best, titleHits: hits.filter((hit) => hit.confidence === "title").length } : null;
}

export function seniorityFromTitle(title) {
  const text = normalizeText(title);
  if (/\b(?:working student|werkstudent|student worker|student assistant|studentische|studentischer|student job|studentjob)\b/.test(text)) {
    return "working-student";
  }
  if (/\b(?:intern|internship|praktikant|praktikum|pflichtpraktikum)\b/.test(text)) return "intern";
  if (/\b(?:master thesis|masterarbeit|bachelor thesis|bachelorarbeit|thesis)\b/.test(text)) return "thesis";
  if (/\b(?:graduate|trainee|entry level|entry-level|early career|absolvent)\b/.test(text)) return "early-career";
  if (/\b(?:principal|staff|distinguished|fellow|chief)\b/.test(text)) return "principal";
  if (/\b(?:head of|director|vp|vice president)\b/.test(text)) return "executive";
  if (/\b(?:engineering manager|people manager|manager)\b/.test(text)) return "manager";
  if (/\b(?:lead|team lead|tech lead|technical lead)\b/.test(text)) return "lead";
  if (/\b(?:senior|sr)\b/.test(text)) return "senior";
  if (/\b(?:junior|jr|associate)\b/.test(text)) return "early-career";
  return "mid";
}

const SENIORITY_ADJUSTMENT = {
  "working-student": 0,
  intern: -5,
  thesis: -10,
  "early-career": 3,
  mid: 2,
  senior: -7,
  lead: -14,
  principal: -22,
  manager: -20,
  executive: -28,
};

function yearsRequired(description) {
  const text = String(description ?? "");
  const found = [];
  const patterns = [
    /(?:experience|experienced|background)[^.\n]{0,90}?(\d{1,2})\s*(?:\+|plus)?\s*(?:-|–|to)?\s*(?:\d{1,2})?\s*years?/gi,
    /(\d{1,2})\s*(?:\+|plus)?\s*years?(?:\s+of)?\s+(?:professional |industry |relevant |hands-on )?experience/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value > 0) found.push(value);
    }
  }
  return found.length ? Math.max(...found) : null;
}

export function germanRequired(description) {
  const text = normalizeText(description);
  if (!text) return false;
  if (/verhandlungssicher/.test(text)) return true;
  const re = /(?:german|deutsch)[^.\n]{0,55}?\b(?:c1|c2|fluent|fluency|native|muttersprach\w*|mandatory|must|required)\b|\b(?:c1|c2|fluent|native|verhandlungssicher)\b[^.\n]{0,35}?(?:german|deutsch)/g;
  for (const match of text.matchAll(re)) {
    const window = text.slice(Math.max(0, match.index - 25), match.index + match[0].length + 35);
    if (/\b(?:plus|advantage|beneficial|nice to have|not required|optional|welcome)\b/.test(window)) continue;
    return true;
  }
  return false;
}

function phdRequired(description) {
  const text = normalizeText(description);
  return /(?:ph\.?\s?d|doctora(?:te|l))\s+(?:is\s+)?required|required\s+(?:ph\.?\s?d|doctora(?:te|l))|must\s+(?:hold|have)\s+(?:a\s+)?(?:ph\.?\s?d|doctora(?:te|l))/.test(text);
}

function locationSegments(location) {
  return String(location ?? "")
    .split(/[;|]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function scoreLocationSegment(text, profile) {
  const places = profile.locations ?? {};
  const normalized = normalizeText(text);
  const hasCore = hasAny(normalized, places.core);
  const hasBavaria = hasAny(normalized, places.bavaria);
  const hasGermany = hasAny(normalized, places.germany);
  const hasRemote = hasAny(normalized, places.remote);
  const hasEurope = hasAny(normalized, places.europe);
  const hasWorldwide = hasAny(normalized, places.worldwide);
  const hasBlocked = hasAny(normalized, profile.search?.blockedRegions);

  if (hasCore) return { score: 100, label: "Erlangen / Nuremberg area" };
  if (hasRemote) {
    if (hasBavaria || hasGermany) return { score: 97, label: "Remote in Germany" };
    if (hasEurope || hasWorldwide) return { score: 86, label: "Remote in Europe / worldwide" };
    if (hasBlocked) return { score: 25, label: "Remote, outside the target region" };
    return { score: 80, label: "Remote, location unspecified" };
  }
  if (hasBavaria) return { score: 92, label: "Bavaria" };
  if (hasGermany) return { score: 68, label: "Elsewhere in Germany" };
  if (hasEurope) return { score: 58, label: "Elsewhere in Europe" };
  if (hasBlocked) return { score: 22, label: "Outside the target region" };
  return { score: 55, label: "Location not stated clearly" };
}

export function locationScore(job, profile) {
  const segments = locationSegments(job.location);
  if (!segments.length) {
    return job.remote ? { score: 80, label: "Remote, location unspecified" } : { score: 55, label: "Location not stated" };
  }
  const candidates = segments.map((segment) => scoreLocationSegment(segment, profile));
  return candidates.sort((a, b) => b.score - a.score)[0];
}

export function locationEligible(job, profile) {
  return locationScore(job, profile).score >= 60;
}

const GENERIC_WORK_TYPE_TERMS = new Set([
  "working student",
  "werkstudent",
  "student worker",
  "student assistant",
  "studentische",
  "studentischer",
  "student job",
  "studentjob",
  "graduate",
  "trainee",
  "intern",
  "internship",
]);

const STUDENT_TECH_TERMS = [
  "software",
  "developer",
  "development",
  "engineering",
  "engineer",
  "devops",
  "cloud",
  "platform",
  "data",
  "ml",
  "ai",
  "ki",
  "python",
  "java",
  "typescript",
  "node",
  "web",
  "backend",
  "frontend",
  "fullstack",
  "full stack",
  "security",
  "kubernetes",
  "infrastructure",
  "infrastruktur",
  "system",
  "informatik",
  "computer",
  "tech",
  "digital",
  "analytics",
  "database",
  "daten",
  "qa",
  "test",
  "embedded",
  "robotik",
  "automation",
  "it",
];

export function jobTitleEligible(title, profile) {
  const normalized = normalizeText(title);
  const excluded = (profile.search?.titleExclude ?? []).some((term) => hasTerm(normalized, term));
  if (excluded) return false;
  const includes = (profile.search?.titleInclude ?? []).filter((term) => hasTerm(normalized, term));
  if (!includes.length) return false;

  // "Working Student" alone is a work type, not a career direction. Require a
  // technical role signal so generic operations/marketing/recruiting student ads
  // do not inherit a target-track rank just because they contain the magic word.
  const onlyGenericWorkType = includes.every((term) => GENERIC_WORK_TYPE_TERMS.has(normalizeText(term)));
  if (onlyGenericWorkType) {
    return STUDENT_TECH_TERMS.some((term) => hasTerm(normalized, term));
  }
  return true;
}

function matchSkills(title, description, profile) {
  const text = normalizeText(`${title} ${description ?? ""}`);
  const groups = profile.skillGroups ?? [];
  let totalWeight = 0;
  let matchedWeight = 0;
  const matched = [];
  const missing = [];

  for (const group of groups) {
    for (const skill of group.skills ?? []) {
      const effectiveWeight = (group.weight ?? 1) * (skill.weight ?? 1);
      totalWeight += effectiveWeight;
      if ((skill.terms ?? []).some((term) => hasTerm(text, term))) {
        matchedWeight += effectiveWeight;
        matched.push({ name: skill.name, group: group.label, weight: effectiveWeight });
      } else {
        missing.push({ name: skill.name, group: group.label, weight: effectiveWeight });
      }
    }
  }

  matched.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
  missing.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
  return { totalWeight, matchedWeight, matched, missing };
}

function scoreEligibility(title, description, seniority, profile) {
  const text = String(description ?? "");
  const start = 88;
  let score = start;
  const gaps = [];

  if (germanRequired(text)) {
    score = Math.min(score, 40);
    gaps.push("German at C1/C2 appears to be required");
  }

  const requiredYears = yearsRequired(text);
  const candidateYears = Number(profile.rankingNotes?.experienceYears ?? 3);
  if (requiredYears && requiredYears > candidateYears) {
    if (requiredYears >= 8) score -= 35;
    else if (requiredYears >= 5) score -= 24;
    else if (requiredYears >= 4) score -= 14;
    else score -= 3;
    gaps.push(`Asks for ${requiredYears}+ years; the profile reflects ${candidateYears}+ years`);
  }

  if (phdRequired(text)) {
    score -= 18;
    gaps.push("A PhD is listed as required");
  }

  if (/\b(?:security clearance|clearance required|ts\/sci|sicherheitsüberprüfung)\b/.test(normalizeText(text))) {
    score -= 22;
    gaps.push("Security clearance may be required");
  }

  if (["principal", "manager", "executive"].includes(seniority)) {
    score -= 14;
    gaps.push(`Seniority is above the target range (${seniority})`);
  } else if (seniority === "lead") {
    score -= 6;
  }

  return { score: clamp(score), gaps, requiredYears, germanRequired: germanRequired(text), phdRequired: phdRequired(text) };
}

function scoreFreshness(postedAt, now, profile) {
  if (!postedAt) return { score: 55, ageDays: null };
  const time = new Date(postedAt).getTime();
  if (!Number.isFinite(time)) return { score: 55, ageDays: null };
  const ageDays = Math.max(0, (now.getTime() - time) / DAY_MS);
  const windowDays = Number(profile.rankingNotes?.freshnessWindowDays ?? 45);
  let score;
  if (ageDays <= 7) score = 100;
  else if (ageDays >= windowDays) score = 20;
  else score = 100 - ((ageDays - 7) / (windowDays - 7)) * 80;
  return { score: clamp(score), ageDays };
}

export function scoreJob(job, profile, now = new Date()) {
  const title = job.title ?? "";
  const description = job.description ?? job.descriptionText ?? "";
  const weights = profile.weights ?? {};
  const track = detectTrack(title, description, profile);
  const seniority = seniorityFromTitle(title);
  const skills = matchSkills(title, description, profile);
  const skillTarget = Number(profile.rankingNotes?.skillTargetFraction ?? 0.58);
  const skillScore = clamp((skills.matchedWeight / Math.max(skills.totalWeight, 1)) / skillTarget * 100);
  const matchedSkillNames = skills.matched.map((skill) => skill.name);

  let roleScore;
  if (track) {
    roleScore = 55 + 45 * track.score;
    if (track.confidence === "description") roleScore -= 6;
    roleScore += Math.min(4, Math.max(0, track.titleHits - 1) * 2);
  } else {
    roleScore = 35;
  }
  roleScore = clamp(roleScore + (SENIORITY_ADJUSTMENT[seniority] ?? 0));

  const location = locationScore(job, profile);
  const eligibility = scoreEligibility(title, description, seniority, profile);
  const freshness = scoreFreshness(job.postedAt, now, profile);

  const breakdown = {
    skills: rounded(skillScore),
    role: rounded(roleScore),
    location: rounded(location.score),
    eligibility: rounded(eligibility.score),
    freshness: rounded(freshness.score),
  };

  const weightTotal = Object.values(weights).reduce((sum, value) => sum + Number(value), 0);
  if (!weightTotal) throw new Error("Profile weights are missing or zero");
  const score = rounded(
    (breakdown.skills * Number(weights.skills ?? 0)
      + breakdown.role * Number(weights.role ?? 0)
      + breakdown.location * Number(weights.location ?? 0)
      + breakdown.eligibility * Number(weights.eligibility ?? 0)
      + breakdown.freshness * Number(weights.freshness ?? 0)) / weightTotal,
  );

  const strengths = [];
  if (track) {
    strengths.push(
      track.confidence === "title"
        ? `Title aligns with ${track.label}`
        : `Description points to ${track.label}`,
    );
  }
  if (matchedSkillNames.length) {
    strengths.push(`Matches ${matchedSkillNames.length} CV skills, including ${matchedSkillNames.slice(0, 5).join(", ")}`);
  }
  if (location.score >= 92) strengths.push(location.label);
  if (freshness.ageDays !== null && freshness.ageDays <= 10) strengths.push(`Posted ${formatNumber(freshness.ageDays)} days ago`);

  const gaps = [...eligibility.gaps];
  const missingTop = skills.missing.slice(0, 4).map((skill) => skill.name);
  if (missingTop.length) gaps.push(`No explicit mention: ${missingTop.join(", ")}`);
  if (skills.matched.length < 6) gaps.push("Thin skill overlap in the available description");

  const fitLabel = score >= 85 ? "Strong" : score >= 72 ? "Good" : score >= 58 ? "Possible" : "Stretch";
  const reasons = [
    track ? `${track.label} (${track.confidence === "title" ? "title" : "description"} evidence)` : "Limited role alignment",
    `${matchedSkillNames.length} CV skills matched`,
    location.label,
    freshness.ageDays === null ? "Posting date unavailable" : `${formatNumber(freshness.ageDays)} days old`,
  ];

  return {
    score,
    fitLabel,
    breakdown,
    track: track ? { id: track.id, label: track.label, confidence: track.confidence } : null,
    seniority,
    matchedSkills: matchedSkillNames,
    missingSkills: skills.missing.map((skill) => skill.name),
    strengths,
    gaps: uniqueBy(gaps, (gap) => gap).slice(0, 8),
    rankReasons: reasons,
    evidence: {
      matchedSkillCount: skills.matched.length,
      totalSkillCount: skills.matched.length + skills.missing.length,
      requiredYears: eligibility.requiredYears,
      germanRequired: eligibility.germanRequired,
      phdRequired: eligibility.phdRequired,
      locationLabel: location.label,
    },
  };
}

export function rankJobs(jobs, profile, now = new Date()) {
  const current = now instanceof Date ? now : new Date(now);
  const scored = jobs.map((job) => ({ ...job, ...scoreJob(job, profile, current) }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aTime = a.postedAt ? new Date(a.postedAt).getTime() : 0;
    const bTime = b.postedAt ? new Date(b.postedAt).getTime() : 0;
    if (bTime !== aTime) return bTime - aTime;
    return `${a.company} ${a.title}`.localeCompare(`${b.company} ${b.title}`);
  });
  return scored.map((job, index) => ({ ...job, rank: index + 1 }));
}
