/* Job tracker app. Reads jobs.json and reads/writes status.json, either from the local
   server on your PC (serve.py) or from your PRIVATE GitHub data repo with your token.
   All job text is untrusted: it is only ever set with textContent, never as HTML. */
"use strict";

const STAGES = ["saved", "applied", "interview", "offer", "rejected", "skipped"];
const STAGE_LABEL = { saved: "Saved", applied: "Applied", interview: "Interview", offer: "Offer", rejected: "Rejected", skipped: "Skipped" };
const LS = { repo: "jobs.repo", token: "jobs.token", jobs: "jobs.cache", status: "jobs.status", dirty: "jobs.dirty" };
/* localStorage can throw (private mode, blocked storage): then the app still works, it just forgets. */
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* not saved */ } },
  remove: (k) => { try { localStorage.removeItem(k); } catch { /* nothing to remove */ } },
};

const state = {
  tab: "today", data: null, status: {}, statusSha: null,
  all: { q: "", good: false, alerts: false, safe: false, resume: "", tracked: false },
  trackerStage: "applied", openCompanies: new Set(), todayCompany: "", role: "",
};

/* ---------- tiny DOM helper: never uses innerHTML ---------- */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of nodes(kids)) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const $ = (id) => document.getElementById(id);
/* Lists of children may hold nested arrays and null for "nothing here": flatten and drop those. */
const nodes = (...xs) => xs.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false);
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u) ? u : null);
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 3200);
}
function setSync(msg) { $("sync").textContent = msg; }

/* ---------- data sources ---------- */
const isLocal = () => ["localhost", "127.0.0.1"].includes(location.hostname) && !store.get(LS.token);
const cfg = () => ({ repo: store.get(LS.repo) || "", token: store.get(LS.token) || "" });
const ghUrl = (path) => `https://api.github.com/repos/${cfg().repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
const ghHeaders = (raw) => ({
  Authorization: `Bearer ${cfg().token}`, "X-GitHub-Api-Version": "2022-11-28",
  Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
});
const b64ToText = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\n/g, "")), (c) => c.charCodeAt(0)));
function textToB64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function check(resp, what) {
  if (resp.ok) return resp;
  const hint = { 401: "token wrong or expired", 403: "token has no access", 404: "repo or file not found" }[resp.status] || "";
  throw new Error(`${what}: HTTP ${resp.status} ${hint}`.trim());
}

const source = {
  async jobs() {
    if (isLocal()) return (await check(await fetch("data/jobs.json", { cache: "no-store" }), "jobs")).json();
    return (await check(await fetch(ghUrl("jobs.json"), { headers: ghHeaders(true), cache: "no-store" }), "jobs")).json();
  },
  async status() {
    if (isLocal()) {
      const r = await fetch("data/status.json", { cache: "no-store" });
      return { data: r.status === 404 ? {} : await (await check(r, "status")).json(), sha: null };
    }
    const r = await fetch(ghUrl("status.json"), { headers: ghHeaders(false), cache: "no-store" });
    if (r.status === 404) return { data: {}, sha: null };
    const j = await (await check(r, "status")).json();
    return { data: JSON.parse(b64ToText(j.content)), sha: j.sha };
  },
  async saveStatus(data, sha) {
    const text = JSON.stringify(data, null, 1);
    if (isLocal()) {
      await check(await fetch("data/status.json", { method: "PUT", headers: { "Content-Type": "application/json" }, body: text }), "save");
      return null;
    }
    const body = { message: "Update status from the app", content: textToB64(text) };
    if (sha) body.sha = sha;
    const r = await fetch(ghUrl("status.json"), { method: "PUT", headers: { ...ghHeaders(false), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (r.status === 409 || r.status === 422) { const e = new Error("conflict"); e.conflict = true; throw e; }
    return (await (await check(r, "save")).json()).content.sha;
  },
  async resume(name) {
    const r = isLocal()
      ? await fetch(`data/resumes/${encodeURIComponent(name)}`)
      : await fetch(ghUrl(`resumes/${name}`), { headers: ghHeaders(true) });
    // GitHub labels raw files with its own type; phones need application/pdf to open them.
    return new Blob([await (await check(r, "resume")).blob()], { type: "application/pdf" });
  },
};

/* ---------- status: merged per job by the newest "updated" ---------- */
function merge(remote, local) {
  const out = { ...remote };
  for (const [k, v] of Object.entries(local || {}))
    if (!out[k] || (v.updated || "") > (out[k].updated || "")) out[k] = v;
  return out;
}
async function pushStatus() {
  store.set(LS.status, JSON.stringify(state.status));
  store.set(LS.dirty, "1");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      state.statusSha = await source.saveStatus(state.status, state.statusSha);
      store.remove(LS.dirty);
      setSync("Saved");
      return;
    } catch (e) {
      if (e.conflict && attempt === 0) {            // changed elsewhere: merge and try again
        const fresh = await source.status();
        state.status = merge(fresh.data, state.status); state.statusSha = fresh.sha;
        continue;
      }
      setSync("Not synced");
      toast("Saved on this device. It will sync on the next refresh.");
      return;
    }
  }
}
function setStage(key, stage) {
  const now = new Date().toISOString();
  const cur = state.status[key] || { history: [] };
  if (cur.stage === stage) return;
  state.status[key] = { ...cur, stage, updated: now, history: [...(cur.history || []), { stage, date: now.slice(0, 10) }] };
  pushStatus();
}
function setNote(key, note) {
  const cur = state.status[key] || { history: [] };
  if ((cur.note || "") === note) return;
  state.status[key] = { ...cur, note, updated: new Date().toISOString() };
  pushStatus();
}

/* ---------- loading ---------- */
async function load() {
  if (!isLocal() && !(cfg().repo && cfg().token)) { state.tab = "settings"; render(); return; }
  const cachedJobs = store.get(LS.jobs);
  if (cachedJobs && !state.data) { state.data = JSON.parse(cachedJobs); state.status = JSON.parse(store.get(LS.status) || "{}"); render(); }
  setSync("Syncing…");
  try {
    const [jobs, st] = await Promise.all([source.jobs(), source.status()]);
    const local = store.get(LS.dirty) ? JSON.parse(store.get(LS.status) || "{}") : {};
    state.data = jobs; state.status = merge(st.data, local); state.statusSha = st.sha;
    store.set(LS.jobs, JSON.stringify(jobs));
    if (store.get(LS.dirty)) await pushStatus();
    store.set(LS.status, JSON.stringify(state.status));
    setSync(`Updated ${when(jobs.generated)}`);
  } catch (e) {
    setSync(state.data ? "Offline: showing saved copy" : "");
    toast(e.message);
    if (!state.data && !isLocal()) state.tab = "settings";
  }
  render();
}

/* ---------- words for people ---------- */
function when(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time
    : `${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}
/* "India, Bengaluru; India, Pune; India" -> "Bengaluru, Pune" */
function cities(places) {
  const names = (places || "").split(";").map((p) => p.trim().replace(/^IN - /, "").split(",")
    .map((x) => x.trim().split(" - ")[0]).filter((x) => x && !/^(india|ind)$/i.test(x))[0]).filter(Boolean);
  const list = [...new Set(names)];
  if (!list.length) return places ? "India" : "";
  return list.length > 3 ? `${list.slice(0, 2).join(", ")} and ${list.length - 2} more` : list.join(", ");
}
const WORDS = { ml: "ML", ai: "AI", llm: "LLM", api: "API", cpp: "C++", fullstack: "Full-stack" };
function resumeName(file) {
  const text = (file || "").replace(/\.pdf$/i, "").split(/[_\s-]+/).map((w) => WORDS[w.toLowerCase()] || w).join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
/* Some feeds give only a short code such as "hp". */
const companyName = (name) => (name && name === name.toLowerCase() ? (name.length <= 3 ? name.toUpperCase() : name.charAt(0).toUpperCase() + name.slice(1)) : name || "");
const wantsPhd = (job) => /\bPh\.?\s?D\b/i.test(job.title);
const isGood = (job) => job.score !== null && job.score >= state.data.apply_min;
const verdict = (job) => (job.score === null ? "Not scored" : job.score >= 8 ? "Strong match" : isGood(job) ? "Good match"
  : job.score >= state.data.apply_min - 2 ? "Partial match" : "Weak match");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + "s"}`;

/* ---------- pieces ---------- */
const stageOf = (job) => (state.status[job.key] || {}).stage || "";
function scoreBox(job) {
  if (job.score === null) return h("div", { class: "score alert" }, "Not scored");
  return h("div", { class: `score ${isGood(job) ? "good" : ""}`, "aria-label": `Score ${job.score} out of 10` }, job.score.toFixed(1));
}
/* One small bar per skill the job asks for: filled = in your resume. */
function skillStrip(job) {
  const have = job.matched.length, all = have + job.missing.length;
  if (!all) return null;
  return h("span", null, h("span", { class: "strip", "aria-hidden": "true" },
    Array.from({ length: Math.min(all, 16) }, (_, i) => h("i", { class: i < Math.round(have * Math.min(all, 16) / all) ? "on" : null }))),
    `${have} of ${plural(all, "skill")}`);
}
function turn() {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), path = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "turn"); svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", "m9 5 7 7-7 7"); svg.append(path);
  return svg;
}
function card(job) {
  const stage = stageOf(job);
  const risk = job.stability.level === 1;
  return h("button", { class: "job", "data-key": job.key, onclick: () => openJob(job.key) },
    scoreBox(job),
    h("div", null,
      h("div", { class: "t" }, job.title),
      h("div", { class: "m" }, [companyName(job.company), cities(job.places)].filter(Boolean).join(", ")),
      h("div", { class: "facts" },
        stage ? h("span", { class: "tag" }, STAGE_LABEL[stage]) : null,
        job.open === false ? h("span", { class: "tag closed" }, "Closed") : null,
        job.found === today() && !stage ? h("span", { class: "tag new" }, "New today") : null,
        wantsPhd(job) ? h("span", { class: "tag warnish" }, "Asks for a PhD") : null,
        skillStrip(job),
        job.years ? h("span", null, `${job.years}+ years`) : null,
        risk ? h("span", { class: "tag warnish" }, job.stability.label.replace(" (not checked yet)", "")) : null,
        job.kind === "alert" ? h("span", null, `From ${job.source === "naukri" ? "Naukri" : "LinkedIn"}`) : null)));
}
const list = (jobs, emptyText) => (jobs.length ? jobs.map(card) : [h("p", { class: "empty" }, emptyText)]);
const sectionTitle = (t, note) => h("h2", { class: "section-title" }, t, note ? [" ", h("small", null, note)] : null);

/* ---------- views ---------- */
function viewToday() {
  const jobs = state.data.jobs.filter((j) => j.open && !stageOf(j));
  const all = jobs.filter((j) => j.kind === "board" && isGood(j)).sort((a, b) => b.score - a.score || (b.found > a.found) - (b.found < a.found));
  const waiting = Object.values(state.data.unread || {}).reduce((a, b) => a + b, 0);
  const good = all.filter((j) => !wantsPhd(j)), phd = all.filter(wantsPhd);
  const alerts = jobs.filter((j) => j.kind === "alert" && j.found >= daysAgo(2));
  const fresh = good.filter((j) => j.found === today()).length;
  const names = [...new Set(good.map((j) => j.company))]
    .map((name) => [name, good.filter((j) => j.company === name).length]).sort((a, b) => b[1] - a[1]);
  if (!names.some(([name]) => name === state.todayCompany)) state.todayCompany = "";
  const chip = (name, label) => h("button", { class: "toggle", "aria-pressed": String(state.todayCompany === name),
    onclick: () => { state.todayCompany = name; render(); } }, label);
  const shown = good.filter((j) => !state.todayCompany || j.company === state.todayCompany);
  return [
    h("p", { class: "lede" }, good.length
      ? `${plural(good.length, "job")} worth applying to${fresh ? `, ${fresh === good.length ? "all" : fresh} found today` : ""}. Best match first.`
      : "Nothing scores high enough to apply to right now. The rest are under All jobs."),
    waiting ? h("p", { class: "help" }, `${plural(waiting, "more new job is", "more new jobs are")} waiting to be read in the next run.`) : null,
    names.length > 1 ? h("div", { class: "toggles" }, chip("", `All ${good.length}`), names.map(([name, n]) => chip(name, `${companyName(name)} ${n}`))) : null,
    shown.map(card),
    phd.length ? h("details", { class: "more" }, h("summary", null, turn(), `${plural(phd.length, "good match", "good matches")} that ask for a PhD`), phd.map(card)) : null,
    sectionTitle("From your job alerts", alerts.length ? "last 2 days" : null), ...list(alerts, "No new LinkedIn or Naukri alerts in the last 2 days."),
  ];
}

/* One section per target company, then "Others" for everyone else. The list comes with jobs.json. */
function viewCompanies() {
  const targets = state.data.targets || [];
  if (!targets.length) return [h("p", { class: "empty" }, "Company sections appear after the next run of the job agent.")];
  const open = state.data.jobs.filter((j) => j.open && stageOf(j) !== "skipped");
  const of = (t) => open.filter((j) => (j.target || "Others") === t.name).sort((a, b) => wantsPhd(a) - wantsPhd(b) || (b.score ?? -1) - (a.score ?? -1));
  const hiring = targets.filter((t) => t.name !== "Others" && of(t).length).length;
  let group = null;
  return [h("p", { class: "lede" }, `${hiring} of your ${targets.length - 1} target companies have a job for you to look at.`), targets.map((t) => {
    const jobs = of(t), good = jobs.filter((j) => isGood(j) && !wantsPhd(j)).length;
    const waiting = (state.data.unread || {})[t.name] || 0;
    const stop = (state.data.blocked || []).find((b) => b.name === t.name);
    const heading = t.group !== group ? sectionTitle(t.name === "Others" ? "Everyone else" : t.group) : null;
    group = t.group;
    const box = h("details", { class: `company ${jobs.length ? "" : "none"}`, open: state.openCompanies.has(t.name) },
      h("summary", null, h("b", null, t.name === "Others" ? "Other companies" : t.name),
        good ? h("mark", null, `${good} to apply`) : h("span", { class: "n" }, jobs.length ? plural(jobs.length, "job") : waiting ? `${waiting} not read yet` : "None now"), turn()),
      waiting ? h("p", { class: "count" }, `${plural(waiting, "new job")} not read yet. The next run reads ${waiting === 1 ? "it" : "them"}.`) : null,
      good && jobs.length > good ? h("p", { class: "count" }, `${plural(jobs.length, "open job")}, best match first.`) : null,
      stop ? h("p", { class: "count" }, `This site ${refused(stop)}, so new jobs may be missing. `,
        safeUrl(stop.url) ? h("a", { href: stop.url, target: "_blank", rel: "noopener noreferrer" }, "Look there yourself") : null) : null,
      ...((waiting || stop) && !jobs.length ? [] : list(jobs, t.alerts_only ? "This company does not let apps read its job page, so its jobs come only from your LinkedIn and Naukri alerts."
        : "No open job here fits your roles right now. It is checked on every run.")));
    box.addEventListener("toggle", () => state.openCompanies[box.open ? "add" : "delete"](t.name));
    return [heading, box];
  })];
}

/* Career sites that did not let the agent read them on its last run, with links to look there by hand. */
const refused = (b) => (typeof b.code === "number" ? "did not allow automatic reading today" : "did not answer today");
function viewBlocked() {
  const blocked = state.data.blocked || [], alertsOnly = (state.data.targets || []).filter((t) => t.alerts_only).map((t) => t.name);
  if (!blocked.length && !alertsOnly.length) return null;
  const n = blocked.length + alertsOnly.length;
  return h("details", { class: "more" }, h("summary", null, turn(), `${plural(n, "career site")} could not be checked`),
    h("p", { class: "help" }, "These sites did not let the agent read them on its last run, so a job there may be missing from this list. Open a site to look yourself."),
    h("ul", { class: "history" }, blocked.map((b) => h("li", null, safeUrl(b.url) ? h("a", { href: b.url, target: "_blank", rel: "noopener noreferrer" }, b.name) : b.name, typeof b.code === "number" ? null : " (did not answer)")),
      alertsOnly.map((name) => h("li", null, `${name} never allows it. Its jobs come only from your LinkedIn and Naukri alerts.`))));
}

/* The roles followed at every company (roles.py), one at a time. Jobs that need a PhD are already left out. */
function viewRoles() {
  const roles = state.data.roles || [];
  if (!roles.length) return [h("p", { class: "empty" }, "Roles appear after the next run of the job agent.")];
  const open = state.data.jobs.filter((j) => j.open && stageOf(j) !== "skipped");
  const of = (name) => open.filter((j) => j.role === name).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.found > a.found) - (b.found < a.found));
  if (!roles.some((r) => r.name === state.role)) state.role = roles[0].name;
  const jobs = of(state.role), good = jobs.filter(isGood), rest = jobs.filter((j) => !isGood(j));
  const companies = new Set(jobs.map((j) => j.company)).size;
  return [
    h("div", { class: "toggles wrap" }, roles.map((r) => h("button", { class: "toggle", "aria-pressed": String(r.name === state.role),
      onclick: () => { state.role = r.name; render(); } }, `${r.name} ${of(r.name).length}`))),
    h("p", { class: "lede" }, jobs.length
      ? `${plural(jobs.length, "open job")} at ${plural(companies, "company", "companies")}, ${good.length || "none"} worth applying to. Best match first.`
      : "No open job for this role right now. Every company feed is checked on each run."),
    good.map(card),
    rest.length ? [good.length ? sectionTitle("Weaker matches") : null, rest.map(card)] : null,
    viewBlocked(),
  ];
}

function viewAll() {
  const f = state.all;
  const resumes = state.data.resumes || [];
  const toggle = (key, label) => h("button", {
    class: "toggle", "aria-pressed": String(f[key]),
    onclick: () => { f[key] = !f[key]; render(); },
  }, label);
  const search = h("input", {
    class: "search", type: "search", placeholder: "Search by title, company or skill", value: f.q, "aria-label": "Search jobs",
    oninput: (e) => { f.q = e.target.value; renderList(); },
  });
  const resumeSelect = resumes.length > 1 ? h("select", {
    class: "toggle", "aria-label": "Resume", onchange: (e) => { f.resume = e.target.value; render(); },
  }, h("option", { value: "" }, "Any resume"), resumes.map((r) => h("option", { value: r, selected: f.resume === r }, resumeName(r)))) : null;
  const box = h("div");
  function renderList() {
    const q = f.q.trim().toLowerCase();
    const jobs = state.data.jobs.filter((j) => {
      const stage = stageOf(j);
      if (stage === "skipped" && !f.tracked) return false;
      if (stage && !f.tracked) return false;
      if (!j.open && !stage) return false;
      if (f.good && !(j.score !== null && j.score >= state.data.apply_min)) return false;
      if (f.alerts && j.kind !== "alert") return false;
      if (f.safe && j.stability.level !== 3) return false;
      if (f.resume && j.resume !== f.resume) return false;
      if (q && ![j.title, j.company, j.places, ...(j.matched || [])].join(" ").toLowerCase().includes(q)) return false;
      return true;
    }).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    box.replaceChildren(h("p", { class: "count" }, plural(jobs.length, "job")), ...list(jobs, "No jobs match these filters."));
  }
  renderList();
  return [h("div", { class: "filters" }, search,
    h("div", { class: "toggles" }, toggle("good", "Worth applying"), toggle("alerts", "From alerts"),
      toggle("safe", "No recent layoffs"), toggle("tracked", "Include tracked"), resumeSelect)), box];
}

function viewTracker() {
  const tracked = state.data.jobs.filter((j) => stageOf(j));
  const counts = Object.fromEntries(STAGES.map((s) => [s, tracked.filter((j) => stageOf(j) === s).length]));
  const boxes = h("div", { class: "stages" }, STAGES.filter((s) => s !== "skipped").map((s) =>
    h("button", { class: "stage-box", "aria-pressed": String(state.trackerStage === s), onclick: () => { state.trackerStage = s; render(); } },
      h("b", null, counts[s]), STAGE_LABEL[s])));
  const shown = tracked.filter((j) => stageOf(j) === state.trackerStage)
    .sort((a, b) => (state.status[b.key].updated || "").localeCompare(state.status[a.key].updated || ""));
  return [boxes,
    sectionTitle(STAGE_LABEL[state.trackerStage]),
    ...list(shown, state.trackerStage === "applied" ? "When you apply to a job, mark it as Applied and it shows up here." : "Nothing here yet."),
    counts.skipped ? h("button", { class: "toggle", onclick: () => { state.trackerStage = "skipped"; render(); } }, `Show skipped (${counts.skipped})`) : null];
}

function viewSettings() {
  const c = cfg();
  const repo = h("input", { value: c.repo, placeholder: "your-user/job-data", autocapitalize: "off", autocomplete: "off", spellcheck: "false" });
  const token = h("input", { type: "password", value: c.token, placeholder: "github_pat_…", autocomplete: "off" });
  const save = async (e) => {
    e.preventDefault();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo.value.trim())) { toast("Repo must look like your-user/job-data"); return; }
    store.set(LS.repo, repo.value.trim());
    store.set(LS.token, token.value.trim());
    state.tab = "today"; await load();
  };
  return [
    h("form", { class: "form", onsubmit: save },
      h("label", null, "Private data repo", repo),
      h("label", null, "GitHub token", token),
      h("p", { class: "help" }, "Use a fine-grained token that can only access this one repo, with Contents: read and write. It is stored only on this device."),
      h("button", { class: "btn primary", type: "submit" }, "Save and connect")),
    c.token ? h("p", null, h("button", {
      class: "btn", onclick: () => { Object.values(LS).forEach((k) => store.remove(k)); location.reload(); },
    }, "Forget token and saved data")) : null,
    isLocal() ? h("p", { class: "help" }, "You are on the PC version: it works without a token.") : null,
  ];
}

/* ---------- resume tailoring tips (made by the agent, checked in Python) ---------- */
function copyButton(text) {
  return h("button", { class: "toggle copy", onclick: async (e) => {
    try { await navigator.clipboard.writeText(text); e.target.textContent = "Copied"; }
    catch { toast("Could not copy: select the text and copy it by hand."); }
  } }, "Copy new line");
}
/* The new line, with the words that are not in the old one marked. */
function changed(before, after) {
  const norm = (w) => w.toLowerCase().replace(/[^a-z0-9+#%]/g, "");
  const old = new Set(before.split(/\s+/).map(norm));
  return after.split(/(\s+)/).map((w) => (norm(w) && !old.has(norm(w)) ? h("mark", null, w) : w));
}
function fold(title, note, ...kids) {
  return h("details", { class: "fold" }, h("summary", null, h("span", null, title, " ", h("small", null, note)), turn()), kids);
}
function rewriteFold(title, items) {
  if (!items || !items.length) return null;
  return fold(title, plural(items.length, "line"), items.map((x) => h("div", { class: "rewrite" },
    h("p", { class: "now" }, h("b", null, "Now: "), x.current),
    h("p", null, h("b", null, "Change to: "), changed(x.current, x.suggested)),
    (x.flags || []).map((f) => h("p", { class: "warn" }, f)),
    copyButton(x.suggested))));
}
function tipsSection(job) {
  const t = job.tips;
  if (job.kind !== "board") return null;
  if (!t) return isGood(job) ? [h("h3", null, "Fit your resume to this job"), h("p", { class: "help" }, "Tips for this job are made in the next run.")] : null;
  const words = (list) => h("div", { class: "words" }, list.map((k) => h("span", null, k)));
  return [
    h("h3", null, "Fit your resume to this job"),
    t.match !== null ? h("p", null, `Your resume has ${t.have.length} of the ${t.have.length + t.missing.length} key words in this job ad.`) : null,
    t.add.length ? fold("Add to Skills, only if true", plural(t.add.length, "skill"), words(t.add)) : null,
    t.move_up.length ? fold("Move to the front of Skills", plural(t.move_up.length, "skill"), words(t.move_up)) : null,
    rewriteFold("Reword Experience", t.experience),
    rewriteFold("Reword Projects", t.projects),
  ];
}

/* ---------- job detail ---------- */
function openJob(key) {
  const job = state.data.jobs.find((j) => j.key === key);
  if (!job) return;
  const st = state.status[key] || {};
  const url = safeUrl(job.url);
  const askBox = h("div", { hidden: true, class: "ask" });
  const apply = h("a", {
    class: "btn primary", href: url || "#", target: "_blank", rel: "noopener noreferrer", "aria-disabled": url ? null : "true",
    onclick: () => {
      if (!url) return;
      if (!["applied", "interview", "offer"].includes(st.stage))
        {
        askBox.hidden = false;
        askBox.replaceChildren("Did you apply?",
          h("button", { class: "btn", onclick: () => { setStage(key, "applied"); openJob(key); render(); toast("Marked as Applied"); } }, "Yes, mark as Applied"));
      }
    },
  }, job.kind === "alert" ? "Open job page" : "Apply");
  const resumeBtn = h("button", {
    class: "btn", disabled: !job.resume, onclick: async () => {
      try {
        const blob = await source.resume(job.resume);
        const link = h("a", { href: URL.createObjectURL(blob), download: job.resume });
        document.body.append(link); link.click(); link.remove();
      } catch (e) { toast(e.message); }
    },
  }, job.resume ? "Download resume" : "No resume");
  const note = h("textarea", { placeholder: "Referral, recruiter name, test date", "aria-label": "Notes" });
  note.value = st.note || "";
  note.addEventListener("change", () => setNote(key, note.value));

  const skills = [...job.matched.map((x) => h("li", { class: "on" }, x)), ...job.missing.map((x) => h("li", null, x))];
  const fact = (k, v) => (v ? h("div", null, h("dt", null, k), h("dd", null, v)) : null);
  $("sheet-body").replaceChildren(...nodes(
    h("h2", { id: "sheet-title" }, job.title),
    h("p", { class: "m" }, [companyName(job.company), cities(job.places)].filter(Boolean).join(", ")),
    h("div", { class: "verdict" }, scoreBox(job), h("div", null, h("b", null, verdict(job)), h("p", null, job.reason))),
    job.open === false ? h("p", { class: "warn" }, "This job has closed.") : null,
    wantsPhd(job) ? h("p", { class: "warn" }, "The title asks for a PhD. Check the job page before you spend time on it.") : null,
    job.warnings.map((w) => h("p", { class: "warn" }, w)),
    h("dl", { class: "table" },
      fact("Send", job.resume ? `${resumeName(job.resume)} resume` : null),
      job.kind === "board" ? fact("Experience", job.years ? `${job.years}+ years` : "Not stated") : null,
      fact("Salary", job.salary),
      job.stability.level ? fact("Company", job.stability.label) : null),
    skills.length ? [h("h3", null, `You have ${job.matched.length} of the ${skills.length} skills it asks for`), h("ul", { class: "skills" }, skills)] : null,
    tipsSection(job),
    h("h3", null, "Where are you with this job?"),
    h("div", { class: "stage-pick" }, STAGES.map((s) => h("button", {
      class: "toggle", "aria-pressed": String(st.stage === s),
      onclick: () => { setStage(key, s); openJob(key); render(); },
    }, STAGE_LABEL[s]))),
    h("h3", null, "Notes"), note,
    (st.history || []).length ? [h("h3", null, "History"),
      h("ul", { class: "history" }, st.history.map((x) => h("li", null, `${x.date}: ${STAGE_LABEL[x.stage] || x.stage}`)))] : null,
    h("div", { class: "actions" }, askBox, apply, resumeBtn),
  ));
  document.body.classList.add("has-job");
  state.openKey = key; markOpen();
  const fresh = $("sheet").hidden || $("sheet").dataset.key !== key;
  $("sheet").dataset.key = key;
  if (fresh) document.querySelector(".sheet-panel").scrollTop = 0;
  $("sheet").hidden = false;
  $("close-sheet").focus();
}
function markOpen() {
  document.querySelectorAll(".job").forEach((b) => b.setAttribute("aria-current", String(b.dataset.key === state.openKey)));
}
function closeSheet() {
  const key = state.openKey;
  $("sheet").hidden = true; state.openKey = null; document.body.classList.remove("has-job"); markOpen();
  const row = key && [...document.querySelectorAll(".job")].find((b) => b.dataset.key === key);
  if (row) row.focus({ preventScroll: true });
}

/* ---------- render ---------- */
const TITLES = { today: "Today", companies: "Companies", roles: "Roles", all: "All jobs", tracker: "Tracker", settings: "Settings" };
function render() {
  $("title").textContent = TITLES[state.tab];
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-current", b.dataset.tab === state.tab ? "page" : "false"));
  let content;
  if (state.tab === "settings") content = viewSettings();
  else if (!state.data) content = [h("p", { class: "empty" }, "Loading…")];
  else content = { today: viewToday, companies: viewCompanies, roles: viewRoles, all: viewAll, tracker: viewTracker }[state.tab]();
  $("view").replaceChildren(...nodes(content));
  markOpen();
}

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => { state.tab = b.dataset.tab; closeSheet(); render(); window.scrollTo(0, 0); }));
$("open-settings").addEventListener("click", () => { state.tab = "settings"; render(); });
$("refresh").addEventListener("click", load);
$("close-sheet").addEventListener("click", closeSheet);
$("sheet").addEventListener("click", (e) => { if (e.target === $("sheet")) closeSheet(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

/* Links straight to a screen or a job: #roles, #all, #tracker, #settings, #job=<key> (used by the email). */
function route() {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (TITLES[hash]) state.tab = hash;
  return hash.startsWith("job=") ? hash.slice(4) : null;
}
const startJob = route();
load().then(() => { if (startJob && state.data) openJob(startJob); });
window.addEventListener("hashchange", () => {
  const key = route();
  closeSheet(); render();
  if (key && state.data) openJob(key);
});
