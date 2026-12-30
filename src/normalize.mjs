import { createHash } from "node:crypto";
import { seniorityFromTitle } from "../public/radar.mjs";

const NAMED_ENTITIES = {
  amp: "&",
  apos: "'",
  gt: ">",
  hellip: "…",
  ldquo: "“",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  nbsp: " ",
  ndash: "–",
  quot: '"',
  rdquo: "”",
  rsquo: "’",
};

export function decodeEntities(value) {
  return String(value ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, decimal) => {
      const code = Number.parseInt(decimal, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z]+);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

export function stripHtml(value) {
  if (!value) return "";
  let text = decodeEntities(String(value));
  text = text
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<\s*li\b[^>]*>/gi, "\n- ")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(?:p|div|section|article|h[1-6]|tr|ul|ol)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function collapseWhitespace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  let date;
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const numeric = Number(value);
    date = new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000);
  } else {
    date = new Date(value);
  }
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function makeId(...parts) {
  return createHash("sha1").update(parts.filter(Boolean).join("|")).digest("hex").slice(0, 16);
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function canonicalCompany(value) {
  return collapseWhitespace(String(value ?? "").toLowerCase())
    .replace(/\b(?:gmbh|ag|se|inc|inc\.|ltd|limited|corp|corporation|plc|llc|group|holding|co\.|kg|ohg|ug)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function canonicalTitle(value) {
  return collapseWhitespace(String(value ?? "").toLowerCase())
    .replace(/\((?:m|f|w|d|all genders?|\/)+\)/gi, " ")
    .replace(/\b(?:m|f|w|d)(?:\s*\/\s*(?:m|f|w|d))+\b/gi, " ")
    .replace(/\b(?:all genders?|any gender)\b/gi, " ")
    .replace(/\b(?:hybrid|remote|on-?site)\b/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function primaryCity(location) {
  return canonicalCompany(String(location ?? "").split(/[,;|(]/)[0] ?? "");
}

export function detectEmploymentType(title, explicit, description = "") {
  const text = `${title ?? ""} ${explicit ?? ""}`.toLowerCase();
  const body = String(description ?? "").toLowerCase();
  if (/(working student|werkstudent|student worker|student assistant|studentische|studentischer)/.test(text)) {
    return "Working student";
  }
  if (/(master thesis|masterarbeit|bachelor thesis|bachelorarbeit|\bthesis\b)/.test(text)) return "Thesis";
  if (/(internship|\bintern\b|praktikant|praktikum|pflichtpraktikum)/.test(text)) return "Internship";
  if (/(part[- ]time|teilzeit)/.test(text)) return "Part-time";
  if (/\bfull[- ]?time\b/.test(text) || /full[- ]time/.test(body)) return "Full-time";
  return "Not specified";
}

export function detectRemote(jobTitle, location, explicitRemote, explicitHybrid, explicitWorkplace) {
  const title = String(jobTitle ?? "").toLowerCase();
  const loc = String(location ?? "").toLowerCase();
  const workplace = String(explicitWorkplace ?? "").toLowerCase();
  if (explicitRemote === true || /remote|home office|homeoffice|work from home/.test(loc) || /remote|home office/.test(workplace)) {
    return { remote: true, workplace: "Remote" };
  }
  if (explicitHybrid === true || /hybrid/.test(loc) || /hybrid/.test(workplace)) {
    return { remote: false, workplace: "Hybrid" };
  }
  if (/on-?site|onsite/.test(workplace) || /on-?site|onsite/.test(loc)) {
    return { remote: false, workplace: "On-site" };
  }
  if (/remote|home office|homeoffice/.test(title)) return { remote: true, workplace: "Remote" };
  return { remote: false, workplace: loc ? "On-site" : "Not specified" };
}

export function normalizeDescription(value, maxLength = 9000) {
  const text = stripHtml(value);
  return text.length > maxLength ? `${text.slice(0, maxLength).trimEnd()}…` : text;
}

export function makeJobRecord({
  source,
  sourceLabel,
  sourceJobId,
  title,
  company,
  location,
  url,
  applyUrl = "",
  applyHint = "",
  description = "",
  postedAt = null,
  remote = false,
  workplace = "",
  employmentType = "",
  explicitType = "",
  ats = null,
  needsResolution = false,
  sourcePriority = 0,
}) {
  const cleanTitle = collapseWhitespace(title);
  const cleanCompany = collapseWhitespace(company);
  const cleanLocation = collapseWhitespace(location) || (remote ? "Remote" : "");
  const remoteInfo = detectRemote(cleanTitle, cleanLocation, remote, false, workplace);
  const type = employmentType || detectEmploymentType(cleanTitle, explicitType, description);
  return {
    id: makeId(source, sourceJobId || `${cleanCompany}|${cleanTitle}|${cleanLocation}`),
    source,
    sourceLabel,
    sourceJobId: String(sourceJobId ?? ""),
    sourcePriority,
    title: cleanTitle,
    company: cleanCompany,
    location: cleanLocation,
    url,
    applyUrl: applyUrl || url,
    applyHint,
    description: normalizeDescription(description),
    postedAt: toIso(postedAt),
    remote: remoteInfo.remote,
    workplace: remoteInfo.workplace,
    employmentType: type,
    seniority: seniorityFromTitle(cleanTitle),
    ats,
    needsResolution,
  };
}
