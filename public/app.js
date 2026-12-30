import { normalizeText, rankJobs } from "./radar.mjs";

const state = {
  data: null,
  profile: null,
  jobs: [],
  filters: { query: "", track: "all", location: "all", type: "all", status: "all", sort: "rank" },
  visible: 20,
  activeTab: "ranked",
  workStatuses: {},
  adminToken: "",
  schedulerMessage: { text: "", error: false },
  backend: {
    base: "",
    connected: false,
    adminConfigured: false,
    state: null,
    error: "",
    timer: null,
  },
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const WEIGHT_LABELS = {
  skills: "Skills",
  role: "Role alignment",
  location: "Location",
  eligibility: "Eligibility",
  freshness: "Freshness",
};

const WEIGHT_NOTES = {
  skills: "Weighted CV-skill evidence found in the posting text.",
  role: "How closely the title and description match the target tracks.",
  location: "Erlangen/Nuremberg first, then Bavaria, Germany and remote.",
  eligibility: "Language, seniority, years, PhD and clearance friction.",
  freshness: "Newer postings score higher across a 45-day window.",
};

const METHOD_LABELS = {
  employer_feed: "employer feed",
  ats_api: "ATS re-check",
  direct_http: "employer page",
  ats_feed: "employer feed",
  http_status: "HTTP check",
  page_marker: "closure message",
  platform_only: "platform only",
  apply_link: "apply-link check",
};

const RUN_STATUS_LABELS = {
  dispatching: "Dispatching",
  dispatch_failed: "Dispatch failed",
  dispatch_timeout: "Dispatch timed out",
  queued: "Queued",
  waiting: "Waiting",
  requested: "Requested",
  pending: "Pending",
  in_progress: "Running",
  completed: "Completed",
  success: "Succeeded",
  failure: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
  timed_out: "Timed out",
  action_required: "Action required",
};

const WORKFLOW_STATUS_LABELS = {
  saved: "Saved",
  applied: "Applied",
  ignored: "Ignored",
};

function statusLabel(status) {
  return WORKFLOW_STATUS_LABELS[status] ?? "Seen";
}

function runStatusLabel(run) {
  return RUN_STATUS_LABELS[run.conclusion || run.status] ?? (run.conclusion || run.status || "queued");
}

function formatInterval(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value)) return "—";
  if (value === 1) return "every minute";
  if (value < 60) return `every ${value} minutes`;
  if (value === 60) return "every hour";
  if (value % 60 === 0) return `every ${value / 60} hours`;
  return `every ${value} minutes`;
}

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") {
      node.className = value;
    } else if (key === "text") {
      node.textContent = value;
    } else if (key === "style") {
      for (const [property, propertyValue] of Object.entries(value)) {
        node.style.setProperty(property, String(propertyValue));
      }
    } else if (key === "dataset") {
      Object.assign(node.dataset, value);
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === "href" || key === "src") {
      node.setAttribute(key, value);
    } else {
      node.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function externalLink(label, url, className = "link-button") {
  const safe = safeUrl(url);
  if (!safe) return null;
  return el(
    "a",
    { class: className, href: safe, target: "_blank", rel: "noopener noreferrer" },
    label,
    el("span", { "aria-hidden": "true" }, " ↗"),
  );
}

function formatNumber(value) {
  return new Intl.NumberFormat("en-US").format(Number(value ?? 0));
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

function formatDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Berlin",
    timeZoneName: "short",
  }).format(date);
}

function formatAge(value) {
  if (!value) return "date n/a";
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return "date n/a";
  const days = Math.floor(Math.max(0, Date.now() - time) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "1 day ago";
  if (days < 30) return `${days} days ago`;
  if (days < 90) return `${Math.round(days / 7)} weeks ago`;
  return formatDate(value);
}

function methodLabel(method) {
  return METHOD_LABELS[method] ?? method ?? "checked";
}

function hasAny(text, terms) {
  const normalized = normalizeText(text);
  return (terms ?? []).some((term) => normalized.includes(normalizeText(term)));
}

function verifiedBadge(job) {
  return el(
    "span",
    { class: "badge badge-verified", title: job.verification?.reason ?? "Employer-side liveness was confirmed" },
    "Verified live",
  );
}

function fitBadge(job) {
  const label = job.fitLabel ?? "Possible";
  return el("span", { class: `badge badge-fit fit-${label.toLowerCase()}` }, label);
}

function historyBadge(job) {
  if (job.newSinceLastRun) {
    const label = job.isFirstSeen ? "New · first seen" : "New since last fetch";
    return el(
      "span",
      {
        class: "badge badge-new",
        title: job.isFirstSeen
          ? "Never seen in an earlier fetch."
          : "Seen in older history, but absent from the immediately previous fetch.",
      },
      label,
    );
  }
  return el(
    "span",
    {
      class: "badge badge-seen",
      title: `Present in the previous fetch. Seen ${job.seenCount ?? 1} time${(job.seenCount ?? 1) === 1 ? "" : "s"} in total.`,
    },
    "Seen before",
  );
}

function workflowBadge(job) {
  const status = state.workStatuses[job.historyKey]?.status;
  if (!status) return null;
  return el("span", { class: `badge badge-work is-${status}` }, statusLabel(status));
}

function sourceBadge(job) {
  return el("span", { class: "badge badge-source" }, job.sourceLabel ?? job.source ?? "source");
}

function addSkillChips(container, skills, limit = Infinity) {
  for (const skill of (skills ?? []).slice(0, limit)) {
    container.append(el("span", { class: "skill-chip" }, skill));
  }
  if ((skills ?? []).length > limit) {
    container.append(el("span", { class: "skill-more" }, `+${skills.length - limit} more`));
  }
}

function createList(items, className = "") {
  const list = el("ul", { class: className });
  for (const item of items ?? []) list.append(el("li", {}, item));
  return list;
}

function createWorkflowControls(job) {
  const current = state.workStatuses[job.historyKey]?.status ?? null;
  const connected = state.backend.connected;
  const usable = connected && Boolean(job.historyKey);
  const wrap = el("div", { class: "job-workflow" }, el("span", { class: "workflow-label" }, "Your workflow"));
  const group = el("div", {
    class: "workflow-buttons",
    role: "group",
    "aria-label": `Workflow status for ${job.title} at ${job.company}`,
  });
  for (const [status, label] of [["saved", "Save"], ["applied", "Applied"], ["ignored", "Ignore"]]) {
    const active = current === status;
    const button = el("button", {
      type: "button",
      class: `status-button${active ? " is-active" : ""}`,
      "aria-pressed": active ? "true" : "false",
      disabled: !usable,
      title: !connected
        ? "Connect the scheduler backend to track job states."
        : !state.adminToken
          ? "Unlock scheduler controls to save a status."
          : active
            ? "Click again to clear this status."
            : `Mark this job as ${statusLabel(status).toLowerCase()}.`,
    }, label);
    button.addEventListener("click", () => updateJobStatus(job, status));
    group.append(button);
  }
  wrap.append(group);
  if (connected && !state.adminToken) {
    wrap.append(el("span", { class: "workflow-hint" }, "Unlock controls to edit"));
  } else if (connected && current) {
    wrap.append(el("span", { class: "workflow-hint" }, "Click the active status again to clear it"));
  } else if (!connected) {
    wrap.append(el("span", { class: "workflow-hint" }, "Scheduler not connected"));
  }
  return wrap;
}

function createJobCard(job) {
  const card = el("article", {
    class: "job-card",
    "aria-label": `Rank ${job.rank}: ${job.title} at ${job.company}. Fit score ${job.score} out of 100.`,
  });

  const rank = el(
    "div",
    { class: "job-rank" },
    el("span", { class: "rank-number" }, `#${String(job.rank).padStart(2, "0")}`),
    el(
      "div",
      { class: "score-ring", style: { "--score": job.score }, role: "img", "aria-label": `Fit score ${job.score} out of 100` },
      el("span", { class: "score-value" }, Number(job.score).toFixed(0)),
    ),
  );

  const main = el("div", { class: "job-main" });
  const kicker = el(
    "div",
    { class: "job-kicker" },
    el("span", { class: "company-name" }, job.company),
    verifiedBadge(job),
    fitBadge(job),
    historyBadge(job),
    workflowBadge(job),
  );
  const title = el("h3", { class: "job-title" }, job.title);
  const meta = el(
    "div",
    { class: "job-meta" },
    el("span", { class: "meta-item" }, job.location || "Location not stated"),
    el("span", { class: "meta-item" }, job.employmentType || "Type not stated"),
    el("span", { class: "meta-item" }, formatAge(job.postedAt)),
  );
  const alsoSeen = Array.isArray(job.alsoSeenOn) && job.alsoSeenOn.length
    ? el("p", { class: "also-seen" }, `Also appeared on ${job.alsoSeenOn.join(", ")}; duplicate collapsed.`)
    : null;

  const skillRow = el("div", { class: "job-skill-row" });
  addSkillChips(skillRow, job.matchedSkills, 6);
  if (!job.matchedSkills?.length) {
    skillRow.append(el("span", { class: "skill-more" }, "No explicit CV skills found in the posting text"));
  }

  const actions = el("div", { class: "job-actions" });
  const primaryLink = externalLink("View role", job.applyUrl || job.url, "link-button is-primary");
  if (primaryLink) actions.append(primaryLink);
  if (job.url && job.applyUrl && safeUrl(job.url) !== safeUrl(job.applyUrl)) {
    const sourceLink = externalLink("Source listing", job.url);
    if (sourceLink) actions.append(sourceLink);
  }

  main.append(kicker, title, meta);
  if (alsoSeen) main.append(alsoSeen);
  main.append(skillRow, actions, createWorkflowControls(job));

  const weightTotal = Object.values(state.profile.weights ?? {}).reduce((sum, value) => sum + Number(value), 0);
  const breakdown = el("div", { class: "breakdown" });
  for (const key of Object.keys(state.profile.weights ?? {})) {
    const component = Number(job.breakdown?.[key] ?? 0);
    const weight = Number(state.profile.weights[key] ?? 0);
    breakdown.append(
      el(
        "div",
        { class: "bar-row" },
        el("span", { class: "bar-label" }, WEIGHT_LABELS[key] ?? key),
        el("div", { class: "bar-track", "aria-hidden": "true" }, el("span", { class: "bar-fill", style: { width: `${Math.max(0, Math.min(100, component))}%` } })),
        el("span", { class: "bar-value" }, component.toFixed(0)),
        el("span", { class: "bar-weight" }, `${Math.round((weight / weightTotal) * 100)}%`),
      ),
    );
  }

  const strengthsBlock = el(
    "div",
    { class: "evidence-block" },
    el("h4", {}, "Why it matches"),
    createList(job.strengths?.length ? job.strengths : ["No specific strengths were flagged."]),
  );
  const gapsBlock = el(
    "div",
    { class: "evidence-block is-gaps" },
    el("h4", {}, "Watch-outs"),
    createList(job.gaps?.length ? job.gaps.slice(0, 5) : ["No major gaps flagged by the current rules."]),
  );
  const evidenceGrid = el("div", { class: "evidence-grid" }, strengthsBlock, gapsBlock);

  const allSkills = el("div", { class: "all-skills" });
  addSkillChips(allSkills, job.matchedSkills, 30);
  if (!job.matchedSkills?.length) allSkills.append(el("span", { class: "skill-more" }, "None detected explicitly."));

  const verification = job.verification ?? {};
  const verificationNote = el(
    "div",
    { class: "verification-note" },
    el("strong", {}, `Liveness evidence · ${methodLabel(verification.method)}`),
    el("p", {}, verification.reason ?? "Confirmed by the employer-side check."),
    el(
      "p",
      {},
      `Checked ${formatDateTime(verification.checkedAt)}${verification.httpStatus ? ` · HTTP ${verification.httpStatus}` : ""}.`,
    ),
  );

  const detailsBody = el(
    "div",
    { class: "details-body" },
    el(
      "section",
      {},
      el("p", { class: "details-section-title" }, `Score breakdown · fit score ${job.score.toFixed(1)} / 100`),
      breakdown,
      job.track
        ? el("p", { class: "method-note" }, `Strongest track signal: ${job.track.label} (${job.track.confidence} evidence).`)
        : null,
    ),
    evidenceGrid,
    el(
      "section",
      {},
      el("p", { class: "details-section-title" }, `CV skills found · ${job.matchedSkills?.length ?? 0} of ${job.evidence?.totalSkillCount ?? "—"}`),
      allSkills,
    ),
    el(
      "section",
      {},
      el("p", { class: "details-section-title" }, "Fetch history"),
      el(
        "p",
        { class: "method-note" },
        `${job.newSinceLastRun ? "New since the immediately previous fetch." : "Also present in the immediately previous fetch."} First seen ${formatDateTime(job.firstSeenAt)} · last seen ${formatDateTime(job.lastSeenAt)} · seen ${job.seenCount ?? 1} time${(job.seenCount ?? 1) === 1 ? "" : "s"}.`,
      ),
    ),
    verificationNote,
    el(
      "p",
      { class: "method-note" },
      "A transparent keyword/rule estimate, not a hiring decision. Requirements, work authorization and start dates still need to be checked in the original posting.",
    ),
  );
  const details = el(
    "details",
    { class: "job-details" },
    el("summary", {}, el("span", {}, "Score breakdown & evidence")),
    detailsBody,
  );
  main.append(details);
  card.append(rank, main);
  return card;
}

function createEvidenceCard(job, kind) {
  const stale = kind === "removed";
  const verification = job.verification ?? {};
  const card = el("article", { class: `evidence-card${stale ? " is-stale" : ""}` });
  const top = el(
    "div",
    { class: "evidence-top" },
    el("span", { class: "company-name" }, job.company),
    el("span", { class: `badge ${stale ? "badge-stale" : "badge-review"}` }, stale ? "Stale · blocked" : "Needs review"),
    sourceBadge(job),
  );
  const meta = el(
    "div",
    { class: "evidence-meta" },
    el("span", {}, job.location || "Location not stated"),
    el("span", {}, job.employmentType || "Type not stated"),
    el("span", {}, formatAge(job.postedAt)),
    verification.httpStatus ? el("span", {}, `HTTP ${verification.httpStatus}`) : null,
  );
  const reason = el(
    "p",
    { class: "evidence-reason" },
    stale
      ? job.removalReason || verification.reason || "The employer-side check reported this role as closed."
      : verification.reason || "Employer-side liveness could not be confirmed.",
  );
  const links = el("div", { class: "evidence-links" });
  const apply = externalLink(stale ? "Apply link that failed" : "Check apply link", job.applyUrl, "link-button");
  const source = externalLink("Source listing", job.url, "link-button");
  if (apply) links.append(apply);
  if (source && safeUrl(job.url) !== safeUrl(job.applyUrl)) links.append(source);
  card.append(top, el("h3", { class: "evidence-title" }, job.title), meta, reason, links);
  return card;
}

function populateProfile() {
  const profile = state.profile;
  $("#profileName").textContent = profile.name;
  $("#profileHeadline").textContent = profile.headline ?? "";
  $("#profileSummary").textContent = profile.summary ?? "";
  $("#profileLocation").textContent = profile.location ?? "—";
  $("#profileExperience").textContent = `${profile.experienceYears ?? 0}+ years`;
  $("#profileLanguages").textContent = profile.languageSummary ?? "—";

  const topSkills = (profile.skillGroups ?? [])
    .flatMap((group) => (group.skills ?? []).map((skill) => ({
      name: skill.name,
      weight: (group.weight ?? 1) * (skill.weight ?? 1),
    })))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 6);
  const container = $("#profileTopSkills");
  container.replaceChildren();
  for (const skill of topSkills) container.append(el("span", { class: "skill-chip" }, skill.name));
}

function populateSelects() {
  const tracks = new Map();
  for (const track of state.profile.targetTracks ?? []) tracks.set(track.id, track.label);
  const select = $("#trackFilter");
  const current = select.value || "all";
  select.replaceChildren(el("option", { value: "all" }, "All tracks"));
  for (const [id, label] of tracks) select.append(el("option", { value: id }, label));
  select.value = current;
}

function populateStats() {
  const stats = state.data.stats;
  const feeds = (stats.sources ?? []).filter((source) => source.status !== "failed").length;
  const newLive = Number(stats.newLiveSinceLastRun ?? 0);
  const seenLive = Number(stats.seenLiveSinceLastRun ?? stats.verifiedLive ?? 0);
  const firstSeen = Number(stats.firstSeenLive ?? 0);
  const shownAll = Number(stats.published) >= Number(stats.verifiedLive);
  const cards = [
    {
      value: formatNumber(stats.verifiedLive),
      label: "Confirmed live at employer",
      detail: shownAll
        ? "Every ranked live role is shown in the shortlist"
        : `${formatNumber(stats.published)} highest-ranked roles are shown`,
      tone: "is-live",
    },
    {
      value: formatNumber(newLive),
      label: "New since last fetch",
      detail: `${formatNumber(firstSeen)} never seen in any earlier fetch`,
      tone: "is-new",
    },
    {
      value: formatNumber(seenLive),
      label: "Seen before, still live",
      detail: "Present in the previous fetch and still listed at the employer",
      tone: "is-seen",
    },
    {
      value: formatNumber(stats.staleRemoved),
      label: "Stale, blocked",
      detail: "Employer system returned 404/410 or a closure message",
      tone: "is-stale",
    },
    {
      value: formatNumber(stats.unverified),
      label: "Needs manual review",
      detail: "Rate-limited, JavaScript-only or no clear employer evidence",
      tone: "is-review",
    },
  ];
  const grid = $("#statGrid");
  grid.replaceChildren(
    ...cards.map((card) =>
      el(
        "article",
        { class: `stat-card ${card.tone}` },
        el("span", { class: "stat-value" }, card.value),
        el("span", { class: "stat-label" }, card.label),
        el("span", { class: "stat-detail" }, card.detail),
      ),
    ),
  );
  $("#snapshotTime").textContent = `Fetched ${formatDateTime(state.data.generatedAt)}`;
  $("#sourceNote").textContent = `Scanned ${formatNumber(stats.rawRowsScanned)} rows across ${formatNumber(feeds)} public feeds; ${formatNumber(stats.candidatesAfterSourceFilters)} passed title/location screening and ${formatNumber(stats.duplicatesCollapsed)} overlaps were collapsed. ${shownAll ? `All ${formatNumber(stats.verifiedLive)} verified live roles are published.` : `${formatNumber(stats.published)} of ${formatNumber(stats.verifiedLive)} verified live roles are published.`}`;
  $("#lastUpdated").textContent = `Last crawl · ${formatDateTime(state.data.generatedAt)}`;
  $("#ledgerHeadline").textContent = `${formatNumber(stats.staleRemoved)} stale role${stats.staleRemoved === 1 ? "" : "s"} blocked; ${formatNumber(stats.unverified)} left for manual review.`;
}

function populateSources() {
  const container = $("#sourcesList");
  container.replaceChildren(
    ...(state.data.stats.sources ?? []).map((source) =>
      el(
        "div",
        { class: "source-row", title: source.issues?.length ? source.issues.join("; ") : "" },
        el(
          "span",
          { class: "source-name" },
          el("span", { class: `source-dot${source.status === "partial" ? " is-partial" : source.status === "failed" ? " is-failed" : ""}`, "aria-hidden": "true" }),
          source.label,
        ),
        el("span", { class: "source-count" }, `${formatNumber(source.fetched)} scanned · ${formatNumber(source.candidates)} candidate${source.candidates === 1 ? "" : "s"}${source.status !== "ok" ? ` · ${source.status}` : ""}`),
      ),
    ),
  );
}

function populateWeights() {
  const weights = state.profile.weights ?? {};
  const total = Object.values(weights).reduce((sum, value) => sum + Number(value), 0);
  const grid = $("#weightGrid");
  grid.replaceChildren(
    ...Object.keys(weights).map((key) =>
      el(
        "article",
        { class: "weight-card" },
        el("span", { class: "weight-value" }, `${Math.round((Number(weights[key]) / total) * 100)}%`),
        el("span", { class: "weight-label" }, WEIGHT_LABELS[key] ?? key),
        el("p", { class: "weight-note" }, WEIGHT_NOTES[key] ?? ""),
      ),
    ),
  );
}

function renderCounts() {
  const counts = {
    ranked: state.jobs.length,
    review: state.data.unverified?.length ?? 0,
    removed: state.data.removed?.length ?? 0,
  };
  for (const [key, value] of Object.entries(counts)) {
    const badge = $(`[data-count="${key}"]`);
    if (badge) badge.textContent = formatNumber(value);
  }
}

function activateTab(name, { focus = false } = {}) {
  if (!["ranked", "review", "removed"].includes(name)) return;
  state.activeTab = name;
  for (const button of $$(".tab")) {
    const active = button.dataset.tab === name;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", active ? "true" : "false");
    button.tabIndex = active ? 0 : -1;
    if (active && focus) button.focus();
  }
  for (const panelName of ["ranked", "review", "removed"]) {
    const panel = $(`#${panelName}-panel`);
    if (panel) panel.hidden = panelName !== name;
  }
}

function matchesLocationFilter(job, value) {
  if (value === "all") return true;
  const places = state.profile.locations ?? {};
  const text = normalizeText(job.location);
  const remote = job.remote === true || hasAny(text, places.remote);
  const core = hasAny(text, places.core);
  const bavaria = hasAny(text, places.bavaria);
  const germany = hasAny(text, places.germany);
  if (value === "core") return core;
  if (value === "bavaria") return core || bavaria;
  if (value === "germany") return core || bavaria || germany;
  if (value === "remote") return remote;
  return true;
}

function filteredJobs() {
  const { query, track, location, type, status, sort } = state.filters;
  const queryTokens = normalizeText(query).split(" ").filter(Boolean);
  const filtered = state.jobs.filter((job) => {
    const haystack = normalizeText([
      job.title,
      job.company,
      job.location,
      job.track?.label ?? "",
      ...(job.matchedSkills ?? []),
    ].join(" "));
    if (queryTokens.length && !queryTokens.every((token) => haystack.includes(token))) return false;
    if (track !== "all" && job.track?.id !== track) return false;
    if (!matchesLocationFilter(job, location)) return false;
    if (type !== "all") {
      const actual = job.employmentType || "Not specified";
      if (type === "Other") {
        if (["Working student", "Internship", "Full-time"].includes(actual)) return false;
      } else if (actual !== type) {
        return false;
      }
    }
    const workflowStatus = state.workStatuses[job.historyKey]?.status ?? null;
    if (status === "new" && !job.newSinceLastRun) return false;
    if (status === "seen" && job.newSinceLastRun) return false;
    if (status === "unworked" && workflowStatus) return false;
    if (["saved", "applied", "ignored"].includes(status) && workflowStatus !== status) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (sort === "newest") {
      const aTime = a.postedAt ? new Date(a.postedAt).getTime() : 0;
      const bTime = b.postedAt ? new Date(b.postedAt).getTime() : 0;
      return bTime - aTime || a.rank - b.rank;
    }
    if (sort === "company") return `${a.company} ${a.title}`.localeCompare(`${b.company} ${b.title}`);
    return a.rank - b.rank;
  });
  return filtered;
}

function renderRankedList() {
  const filtered = filteredJobs();
  const total = filtered.length;
  const visible = filtered.slice(0, state.visible);
  const list = $("#jobList");
  list.replaceChildren(...visible.map(createJobCard));
  const empty = total === 0;
  $("#emptyState").hidden = !empty;
  const remaining = total - visible.length;
  $("#loadMore").hidden = empty || visible.length >= total;
  if (remaining > 0) {
    $("#loadMore").textContent = `Show ${Math.min(20, remaining)} more role${remaining === 1 ? "" : "s"}`;
  }
  $("#listMeta").textContent = total
    ? `Showing ${visible.length} of ${total} matching role${total === 1 ? "" : "s"} · ${state.jobs.length} in the ranked shortlist.`
    : "No roles match the current filters.";
  const stats = state.data.stats;
  const shownAll = Number(stats.published) >= Number(stats.verifiedLive);
  $("#resultSummary").textContent = `${shownAll ? `All ${formatNumber(stats.verifiedLive)}` : `Top ${formatNumber(stats.published)} of ${formatNumber(stats.verifiedLive)}`} employer-verified roles, ranked against the ${state.profile.name} profile. ${formatNumber(stats.newLiveSinceLastRun ?? 0)} live roles are new since the previous fetch.`;
}

function renderEvidenceList(selector, items, kind, emptyMessage) {
  const container = $(selector);
  if (!items?.length) {
    container.replaceChildren(el("p", { class: "method-note" }, emptyMessage));
    return;
  }
  container.replaceChildren(...items.map((job) => createEvidenceCard(job, kind)));
}

function renderTabsContent() {
  renderEvidenceList("#reviewList", state.data.unverified, "review", "No unconfirmed listings in this crawl.");
  renderEvidenceList("#removedList", state.data.removed, "removed", "No stale listings were detected in this crawl.");
}

function clearFilters() {
  state.filters = { query: "", track: "all", location: "all", type: "all", status: "all", sort: "rank" };
  state.visible = 20;
  $("#searchInput").value = "";
  $("#trackFilter").value = "all";
  $("#locationFilter").value = "all";
  $("#typeFilter").value = "all";
  $("#statusFilter").value = "all";
  $("#sortFilter").value = "rank";
  renderRankedList();
}

function bindEvents() {
  $("#searchInput").addEventListener("input", (event) => {
    state.filters.query = event.target.value;
    state.visible = 20;
    renderRankedList();
  });
  for (const [id, key] of [
    ["trackFilter", "track"],
    ["locationFilter", "location"],
    ["typeFilter", "type"],
    ["statusFilter", "status"],
    ["sortFilter", "sort"],
  ]) {
    $(`#${id}`).addEventListener("change", (event) => {
      state.filters[key] = event.target.value;
      state.visible = 20;
      renderRankedList();
    });
  }
  $("#filterForm").addEventListener("submit", (event) => event.preventDefault());
  $("#clearFilters").addEventListener("click", clearFilters);
  $("#emptyClear").addEventListener("click", clearFilters);
  $("#loadMore").addEventListener("click", () => {
    state.visible += 20;
    renderRankedList();
  });

  const tabs = $$(".tab");
  for (const button of tabs) {
    button.addEventListener("click", () => activateTab(button.dataset.tab));
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const current = tabs.findIndex((tab) => tab.dataset.tab === state.activeTab);
      let next = current;
      if (event.key === "ArrowRight") next = (current + 1) % tabs.length;
      if (event.key === "ArrowLeft") next = (current - 1 + tabs.length) % tabs.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = tabs.length - 1;
      activateTab(tabs[next].dataset.tab, { focus: true });
    });
  }

  for (const button of $$("[data-open-tab]")) {
    button.addEventListener("click", () => {
      activateTab(button.dataset.openTab);
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      $("#rankings").scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    });
  }

  $("#scheduleForm").addEventListener("submit", saveSchedule);
  $("#runNow").addEventListener("click", runNow);
  $("#unlockButton").addEventListener("click", unlockControls);
  $("#adminTokenInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      unlockControls();
    }
  });
}

function loadStoredAdminToken() {
  try {
    return window.localStorage.getItem("jobRadarAdminToken") ?? "";
  } catch {
    return "";
  }
}

function storeAdminToken(token) {
  try {
    if (token) window.localStorage.setItem("jobRadarAdminToken", token);
    else window.localStorage.removeItem("jobRadarAdminToken");
  } catch {
    // Private browsing or storage policy can disable localStorage; the token
    // still works for the current page session.
  }
}

function updateSchedulerMessageNode() {
  const node = $("#schedulerMessage");
  if (!node) return;
  node.textContent = state.schedulerMessage.text;
  node.classList.toggle("is-error", Boolean(state.schedulerMessage.error));
}

function setSchedulerMessage(text, error = false) {
  state.schedulerMessage = { text: text ?? "", error: Boolean(error) };
  updateSchedulerMessageNode();
}

async function apiRequest(path, { method = "GET", body, auth = false, token = null } = {}) {
  const base = state.backend.base;
  if (!base) {
    const error = new Error("Scheduler backend is not connected.");
    error.status = 0;
    error.code = "not_connected";
    throw error;
  }
  const headers = { Accept: "application/json" };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (auth) {
    const credential = token ?? state.adminToken;
    if (!credential) {
      const error = new Error("Admin token is required.");
      error.status = 401;
      error.code = "unauthorized";
      throw error;
    }
    headers.Authorization = `Bearer ${credential}`;
  }
  let response;
  try {
    response = await fetch(`${base}${path}`, { method, headers, body: payload, cache: "no-store" });
  } catch (cause) {
    const error = new Error("Scheduler API could not be reached.");
    error.status = 0;
    error.code = "network_error";
    error.cause = cause;
    throw error;
  }
  let data = null;
  const text = await response.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: `Unexpected response from scheduler (HTTP ${response.status})` };
  }
  if (!response.ok) {
    const error = new Error(data?.error || `Scheduler request failed (HTTP ${response.status})`);
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

function handleSchedulerError(error, prefix) {
  if (error?.status === 401) {
    state.adminToken = "";
    storeAdminToken("");
    setSchedulerMessage(`${prefix}: the admin token was rejected. Unlock again.`, true);
    renderScheduler();
    renderRankedList();
    return;
  }
  setSchedulerMessage(`${prefix}: ${error instanceof Error ? error.message : String(error)}`, true);
}

function promptForAdmin(message) {
  setSchedulerMessage(message, false);
  const scheduler = $("#scheduler");
  if (scheduler) {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    scheduler.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }
  const input = $("#adminTokenInput");
  if (input && !input.disabled) input.focus({ preventScroll: true });
}

function renderPresetButtons(presets, disabled) {
  const container = $("#intervalPresets");
  container.replaceChildren();
  for (const [minutes, label] of presets) {
    const button = el("button", {
      type: "button",
      class: "preset-button",
      disabled,
      "aria-label": `Set interval to ${formatInterval(minutes)}`,
    }, label);
    button.addEventListener("click", () => {
      $("#intervalInput").value = String(minutes);
      setSchedulerMessage(`Interval set to ${formatInterval(minutes)}. Save to apply it.`);
    });
    container.append(button);
  }
}

function runTone(run) {
  if (["success"].includes(run.conclusion) || ["success", "completed"].includes(run.status)) return "is-success";
  if (["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(run.conclusion)
    || ["dispatch_failed", "dispatch_timeout"].includes(run.status)) return "is-failure";
  if (["dispatching", "queued", "waiting", "requested", "pending", "in_progress"].includes(run.status)) return "is-active";
  return "is-neutral";
}

function renderRunHistory(runs) {
  const container = $("#runHistoryList");
  if (!runs?.length) {
    container.replaceChildren(el("p", { class: "method-note" }, "No scheduler runs recorded yet. The first due run will appear here."));
    return;
  }
  container.replaceChildren(...runs.map((run) => {
    const active = ["dispatching", "queued", "waiting", "requested", "pending", "in_progress"].includes(run.status);
    const row = el("article", { class: `run-row ${runTone(run)}` });
    const top = el(
      "div",
      { class: "run-row-top" },
      el("span", { class: "run-dot", "aria-hidden": "true" }),
      el("strong", {}, run.trigger === "manual" ? "Manual crawl" : "Scheduled crawl"),
      el("span", { class: "run-status" }, runStatusLabel(run)),
    );
    const times = el(
      "p",
      { class: "run-times" },
      `Dispatched ${formatDateTime(run.dispatched_at)}${run.started_at ? ` · started ${formatDateTime(run.started_at)}` : ""}${run.completed_at ? ` · completed ${formatDateTime(run.completed_at)}` : active ? " · in progress" : ""}`,
    );
    row.append(top, times);
    if (run.live_count !== null && run.live_count !== undefined) {
      row.append(el(
        "p",
        { class: "run-metrics" },
        `${formatNumber(run.new_count ?? 0)} new · ${formatNumber(run.live_count)} live · ${formatNumber(run.stale_count ?? 0)} stale · ${formatNumber(run.unverified_count ?? 0)} review · ${formatNumber(run.fetched ?? 0)} rows`,
      ));
    }
    if (run.error) row.append(el("p", { class: "run-error" }, run.error));
    if (run.html_url) {
      const link = externalLink("Open GitHub run", run.html_url, "link-button");
      if (link) row.append(el("div", { class: "run-links" }, link));
    }
    return row;
  }));
}

function renderScheduler() {
  const connected = state.backend.connected;
  const data = state.backend.state;
  const schedule = data?.schedule;
  const headline = $("#schedulerHeadline");
  const summary = $("#schedulerSummary");
  const nextRun = $("#nextRunAt");
  const mode = $("#schedulerMode");
  const intervalInput = $("#intervalInput");
  const saveButton = $("#saveSchedule");
  const runButton = $("#runNow");
  const tokenInput = $("#adminTokenInput");
  const unlockButton = $("#unlockButton");
  const tokenStatus = $("#tokenStatus");
  const presets = [[1, "1m"], [5, "5m"], [15, "15m"], [60, "1h"], [360, "6h"], [720, "12h"], [1440, "24h"]];

  if (!state.backend.base) {
    headline.textContent = "Static mirror · daily GitHub Actions";
    summary.textContent = "This page shows the latest committed crawl. Connect the scheduler backend to choose an interval from one minute to 24 hours, dispatch crawls on demand and persist Saved/Applied/Ignored state.";
    nextRun.textContent = "Daily schedule";
    mode.textContent = "Static";
    mode.className = "badge badge-source";
    intervalInput.value = "1440";
    intervalInput.disabled = true;
    saveButton.disabled = true;
    runButton.disabled = true;
    tokenInput.disabled = true;
    unlockButton.disabled = true;
    tokenStatus.textContent = "";
    tokenStatus.className = "token-status";
    renderPresetButtons(presets, true);
    renderRunHistory([]);
    updateSchedulerMessageNode();
    return;
  }

  if (!connected) {
    headline.textContent = "Scheduler unreachable";
    summary.textContent = "The configured scheduler API did not respond. The ranked feed above is still the latest committed crawl.";
    nextRun.textContent = "—";
    mode.textContent = "Offline";
    mode.className = "badge badge-stale";
    intervalInput.disabled = true;
    saveButton.disabled = true;
    runButton.disabled = true;
    tokenInput.disabled = true;
    unlockButton.disabled = true;
    tokenStatus.textContent = "";
    tokenStatus.className = "token-status";
    renderPresetButtons(presets, true);
    renderRunHistory([]);
    if (!state.schedulerMessage.text && state.backend.error) {
      state.schedulerMessage = { text: `Scheduler API unavailable: ${state.backend.error}`, error: true };
    }
    updateSchedulerMessageNode();
    return;
  }

  const adminConfigured = state.backend.adminConfigured;
  const activeRun = schedule?.activeRun ?? null;
  const active = Boolean(activeRun);
  headline.textContent = active ? "Crawl in progress" : "Scheduler online";
  summary.textContent = `Crawls ${formatInterval(schedule.intervalMinutes)}. Cloudflare checks the clock each minute and dispatches GitHub Actions when due.${active ? " The next run starts after the current fetch completes." : ""}`;
  nextRun.textContent = active
    ? "After current run"
    : schedule?.dueNow
      ? "Due at next minute check"
      : formatDateTime(schedule?.nextRunAt);
  mode.textContent = "Cloudflare live";
  mode.className = "badge badge-verified";
  if (document.activeElement !== intervalInput) intervalInput.value = String(schedule.intervalMinutes ?? 60);
  intervalInput.disabled = !adminConfigured;
  saveButton.disabled = !adminConfigured;
  runButton.disabled = !adminConfigured || active;
  tokenInput.disabled = !adminConfigured;
  unlockButton.disabled = !adminConfigured;
  tokenStatus.textContent = !adminConfigured ? "Token missing on Worker" : state.adminToken ? "Unlocked" : "Locked";
  tokenStatus.className = `token-status${state.adminToken ? " is-unlocked" : ""}${adminConfigured ? "" : " is-error"}`;
  renderPresetButtons(presets, !adminConfigured);
  renderRunHistory(data?.runs ?? []);
  if (!state.schedulerMessage.text) {
    if (!adminConfigured) state.schedulerMessage = { text: "ADMIN_TOKEN is not set on the Worker; scheduler controls are read-only.", error: true };
    else if (!state.adminToken) state.schedulerMessage = { text: "Read-only until you unlock with the scheduler admin token.", error: false };
  }
  updateSchedulerMessageNode();
}

async function refreshBackend({ silent = false, rerenderJobs = true } = {}) {
  if (!state.backend.base) {
    renderScheduler();
    return;
  }
  try {
    const data = await apiRequest("/api/state", { auth: Boolean(state.adminToken) });
    state.backend.state = data;
    state.backend.connected = true;
    state.backend.adminConfigured = Boolean(data.backend?.adminConfigured);
    state.backend.error = "";
    state.workStatuses = data.jobStatuses ?? {};
    if (!silent) setSchedulerMessage("");
    renderScheduler();
    if (rerenderJobs) renderRankedList();
  } catch (error) {
    state.backend.connected = false;
    state.backend.error = error instanceof Error ? error.message : String(error);
    if (!silent) {
      state.schedulerMessage = { text: `Scheduler API unavailable: ${state.backend.error}`, error: true };
      renderRankedList();
    }
    renderScheduler();
  }
}

async function initBackend() {
  let config = {};
  try {
    const response = await fetch("./data/app-config.json", { cache: "no-store" });
    if (response.ok) config = await response.json();
  } catch {
    config = {};
  }
  const params = new URLSearchParams(window.location.search);
  state.backend.base = String(params.get("api") || config.apiBase || "").trim().replace(/\/+$/, "");
  if (!state.backend.base) {
    renderScheduler();
    return;
  }
  if (state.adminToken) {
    try {
      await apiRequest("/api/auth/check", { method: "POST", auth: true });
    } catch (error) {
      if ([401, 503].includes(error?.status)) {
        state.adminToken = "";
        storeAdminToken("");
      }
    }
  }
  await refreshBackend();
  state.backend.timer = window.setInterval(() => {
    if (!document.hidden) refreshBackend({ silent: true, rerenderJobs: false });
  }, 30_000);
}

async function unlockControls() {
  if (!state.backend.connected) {
    setSchedulerMessage("The scheduler backend is not connected.", true);
    return;
  }
  if (!state.backend.adminConfigured) {
    setSchedulerMessage("ADMIN_TOKEN is not configured on the Worker. Set the secret, then try again.", true);
    return;
  }
  const token = $("#adminTokenInput").value.trim();
  if (!token) {
    setSchedulerMessage("Paste the scheduler admin token to unlock controls.", true);
    $("#adminTokenInput").focus();
    return;
  }
  try {
    await apiRequest("/api/auth/check", { method: "POST", auth: true, token });
    state.adminToken = token;
    storeAdminToken(token);
    $("#adminTokenInput").value = "";
    await refreshBackend({ silent: true, rerenderJobs: true });
    setSchedulerMessage("Controls unlocked in this browser.");
    renderScheduler();
  } catch (error) {
    state.adminToken = "";
    storeAdminToken("");
    handleSchedulerError(error, "Could not unlock controls");
  }
}

async function saveSchedule(event) {
  event.preventDefault();
  if (!state.backend.connected) return;
  if (!state.backend.adminConfigured) {
    setSchedulerMessage("ADMIN_TOKEN is not configured on the Worker; settings are read-only.", true);
    return;
  }
  if (!state.adminToken) {
    promptForAdmin("Enter the scheduler admin token to save an interval.");
    return;
  }
  const value = Number($("#intervalInput").value);
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    setSchedulerMessage("Interval must be a whole number from 1 to 1,440 minutes.", true);
    return;
  }
  setSchedulerMessage("Saving interval…");
  try {
    const response = await apiRequest("/api/schedule", {
      method: "PUT",
      body: { intervalMinutes: value },
      auth: true,
    });
    if (response?.state) {
      state.backend.state = response.state;
      state.workStatuses = response.state.jobStatuses ?? state.workStatuses;
    }
    setSchedulerMessage(`Saved. Crawls will run ${formatInterval(value)}.`);
    renderScheduler();
    renderRankedList();
  } catch (error) {
    handleSchedulerError(error, "Could not save the interval");
  }
}

async function runNow() {
  if (!state.backend.connected) return;
  if (!state.backend.adminConfigured) {
    setSchedulerMessage("ADMIN_TOKEN is not configured on the Worker; crawls cannot be dispatched from here.", true);
    return;
  }
  if (!state.adminToken) {
    promptForAdmin("Enter the scheduler admin token to dispatch a crawl now.");
    return;
  }
  setSchedulerMessage("Dispatching a crawl…");
  try {
    const response = await apiRequest("/api/run", { method: "POST", auth: true });
    if (response?.state) {
      state.backend.state = response.state;
      state.workStatuses = response.state.jobStatuses ?? state.workStatuses;
    }
    setSchedulerMessage("Crawl dispatched. GitHub Actions will run it now; this page polls for the result.");
    renderScheduler();
    window.setTimeout(() => refreshBackend({ silent: true, rerenderJobs: false }), 2500);
  } catch (error) {
    if (error?.status === 409) {
      setSchedulerMessage("A crawl is already running. Wait for it to complete, then try again.", false);
      refreshBackend({ silent: true, rerenderJobs: false });
      return;
    }
    handleSchedulerError(error, "Could not dispatch a crawl");
  }
}

async function updateJobStatus(job, status) {
  if (!job.historyKey) return;
  if (!state.backend.connected) {
    setSchedulerMessage("Connect the scheduler backend before tracking job states.", true);
    return;
  }
  if (!state.adminToken) {
    promptForAdmin(`Enter the scheduler admin token to mark this job as ${statusLabel(status).toLowerCase()}.`);
    return;
  }
  const current = state.workStatuses[job.historyKey]?.status ?? null;
  const nextStatus = current === status ? "seen" : status;
  try {
    const response = await apiRequest(`/api/jobs/${encodeURIComponent(job.historyKey)}/status`, {
      method: "PUT",
      body: { status: nextStatus },
      auth: true,
    });
    if (nextStatus === "seen") delete state.workStatuses[job.historyKey];
    else state.workStatuses[job.historyKey] = { status: nextStatus, updatedAt: response.updatedAt };
    setSchedulerMessage(`${job.company} — ${job.title}: ${nextStatus === "seen" ? "status cleared" : `marked ${statusLabel(nextStatus).toLowerCase()}`}.`);
    renderRankedList();
  } catch (error) {
    if (error?.status === 401) {
      state.adminToken = "";
      storeAdminToken("");
      renderRankedList();
    }
    handleSchedulerError(error, "Could not update the job status");
  }
}

function showLoadError(error) {
  const banner = $("#loadError");
  banner.hidden = false;
  banner.textContent = `Could not load the latest crawl data (${error instanceof Error ? error.message : String(error)}). The site is deployed as static files; make sure data/jobs.json and data/profile.json are available.`;
  $("#resultSummary").textContent = "The job feed could not be loaded.";
}

async function init() {
  try {
    state.adminToken = loadStoredAdminToken();
    const [jobsResponse, profileResponse] = await Promise.all([
      fetch("./data/jobs.json", { cache: "no-store" }),
      fetch("./data/profile.json", { cache: "no-store" }),
    ]);
    if (!jobsResponse.ok || !profileResponse.ok) {
      throw new Error(`feed request failed (${jobsResponse.status}/${profileResponse.status})`);
    }
    state.data = await jobsResponse.json();
    state.profile = await profileResponse.json();
    // Re-run the same deterministic ranking in the browser from the published
    // profile and job text, anchored to the crawl timestamp. This keeps the UI
    // independently verifiable and means no CV data needs to leave the device.
    state.jobs = rankJobs(state.data.jobs ?? [], state.profile, new Date(state.data.generatedAt));
    populateProfile();
    populateSelects();
    populateStats();
    populateSources();
    populateWeights();
    renderCounts();
    renderTabsContent();
    bindEvents();
    activateTab("ranked");
    renderRankedList();
    await initBackend();
    if (window.location.hash) {
      requestAnimationFrame(() => {
        const target = document.getElementById(window.location.hash.slice(1));
        if (target) target.scrollIntoView({ block: "start", behavior: "instant" });
      });
    }
  } catch (error) {
    showLoadError(error);
  }
}

init();
