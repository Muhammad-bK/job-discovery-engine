import { normalizeText, rankJobs } from "./radar.mjs";

const state = {
  data: null,
  profile: null,
  jobs: [],
  filters: { query: "", track: "all", location: "all", type: "all", sort: "rank" },
  visible: 20,
  activeTab: "ranked",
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
  const kicker = el("div", { class: "job-kicker" }, el("span", { class: "company-name" }, job.company), verifiedBadge(job), fitBadge(job));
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
  main.append(skillRow, actions);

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
  const cards = [
    {
      value: formatNumber(feeds),
      label: "Public feeds scanned",
      detail: "Arbeitnow, Greenhouse, Ashby and SmartRecruiters",
      tone: "",
    },
    {
      value: formatNumber(stats.rawRowsScanned),
      label: "Listings scanned",
      detail: `${formatNumber(stats.candidatesAfterSourceFilters)} passed title and location screening`,
      tone: "",
    },
    {
      value: formatNumber(stats.verifiedLive),
      label: "Confirmed live at employer",
      detail: `${formatNumber(stats.published)} highest-ranked roles are shown`,
      tone: "is-live",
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
  $("#snapshotTime").textContent = `Crawled ${formatDateTime(state.data.generatedAt)}`;
  $("#sourceNote").textContent = `${formatNumber(stats.duplicatesCollapsed)} duplicate overlaps collapsed before liveness checks. ${formatNumber(stats.published)} of ${formatNumber(stats.verifiedLive)} verified live roles are published in the shortlist.`;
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
  const { query, track, location, type, sort } = state.filters;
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
  $("#resultSummary").textContent = `Top ${formatNumber(stats.published)} of ${formatNumber(stats.verifiedLive)} employer-verified roles, ranked against the ${state.profile.name} profile.`;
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
  state.filters = { query: "", track: "all", location: "all", type: "all", sort: "rank" };
  state.visible = 20;
  $("#searchInput").value = "";
  $("#trackFilter").value = "all";
  $("#locationFilter").value = "all";
  $("#typeFilter").value = "all";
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
}

function showLoadError(error) {
  const banner = $("#loadError");
  banner.hidden = false;
  banner.textContent = `Could not load the latest crawl data (${error instanceof Error ? error.message : String(error)}). The site is deployed as static files; make sure data/jobs.json and data/profile.json are available.`;
  $("#resultSummary").textContent = "The job feed could not be loaded.";
}

async function init() {
  try {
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
