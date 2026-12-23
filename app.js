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
  trackerStage: "applied",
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
    setSync(`Updated ${jobs.generated.replace("T", " ")}`);
  } catch (e) {
    setSync(state.data ? "Offline: showing saved copy" : "");
    toast(e.message);
    if (!state.data && !isLocal()) state.tab = "settings";
  }
  render();
}

/* ---------- pieces ---------- */
const stageOf = (job) => (state.status[job.key] || {}).stage || "";
function scoreBox(job) {
  if (job.score === null) return h("div", { class: "score alert", "aria-label": "Job alert, not scored" }, "alert");
  const min = state.data.apply_min;
  const cls = job.score >= min ? "good" : job.score >= min - 2 ? "ok" : "";
  return h("div", { class: `score ${cls}`, "aria-label": `Score ${job.score} out of 10` }, job.score.toFixed(1));
}
function stabilityChip(job) {
  const dot = ["⚪", "🔴", "🟡", "🟢"][job.stability.level] || "⚪";
  return h("span", { class: `chip s${job.stability.level}`, title: job.stability.label }, `${dot} ${job.stability.label}`);
}
function card(job) {
  const stage = stageOf(job);
  return h("button", { class: "card", onclick: () => openJob(job.key) },
    scoreBox(job),
    h("div", { class: "body" },
      h("div", { class: "t" }, job.title),
      h("div", { class: "m" }, [job.company, job.places].filter(Boolean).join(" · ")),
      h("div", { class: "row" },
        job.found === today() && !stage ? h("span", { class: "chip new" }, "NEW") : null,
        stage ? h("span", { class: "chip stage" }, STAGE_LABEL[stage]) : null,
        job.open === false ? h("span", { class: "chip closed" }, "Closed") : null,
        stabilityChip(job),
        job.resume ? h("span", { class: "chip" }, `📄 ${job.resume}`) : null,
        job.kind === "alert" ? h("span", { class: "chip" }, job.source) : null)));
}
const list = (jobs, emptyText) => (jobs.length ? jobs.map(card) : [h("p", { class: "empty" }, emptyText)]);
const sectionTitle = (t) => h("h2", { class: "section-title" }, t);

/* ---------- views ---------- */
function viewToday() {
  const jobs = state.data.jobs.filter((j) => j.open && !stageOf(j));
  const good = jobs.filter((j) => j.kind === "board" && j.score >= state.data.apply_min)
    .sort((a, b) => (b.found > a.found) - (b.found < a.found) || b.score - a.score);
  const alerts = jobs.filter((j) => j.kind === "alert" && j.found >= daysAgo(2));
  const safe = jobs.filter((j) => j.kind === "board" && j.stability.level === 3 && j.score >= state.data.apply_min - 2 && j.score < state.data.apply_min)
    .sort((a, b) => b.score - a.score).slice(0, 5);
  return [
    sectionTitle(`Worth applying (${good.length})`), ...list(good, "Nothing above your score bar right now. Check All jobs."),
    sectionTitle(`New from your alerts (${alerts.length})`), ...list(alerts, "No new alert jobs in the last 2 days."),
    sectionTitle(`Safe companies, close match (${safe.length})`), ...list(safe, "None today."),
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
    class: "search", type: "search", placeholder: "Search title, company, skill…", value: f.q, "aria-label": "Search jobs",
    oninput: (e) => { f.q = e.target.value; renderList(); },
  });
  const resumeSelect = resumes.length > 1 ? h("select", {
    class: "toggle", "aria-label": "Resume", onchange: (e) => { f.resume = e.target.value; render(); },
  }, h("option", { value: "" }, "Any resume"), resumes.map((r) => h("option", { value: r, selected: f.resume === r }, r))) : null;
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
    box.replaceChildren(h("p", { class: "count" }, `${jobs.length} jobs`), ...list(jobs, "No jobs match these filters."));
  }
  renderList();
  return [h("div", { class: "filters" }, search,
    h("div", { class: "toggles" }, toggle("good", "Worth applying"), toggle("alerts", "Alerts only"),
      toggle("safe", "🟢 Safe companies"), toggle("tracked", "Show tracked"), resumeSelect)), box];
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
    sectionTitle(`${STAGE_LABEL[state.trackerStage]} (${shown.length})`),
    ...list(shown, state.trackerStage === "applied" ? "Open a job and tap Applied to track it here." : "Nothing here yet."),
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
  } }, "Copy");
}
function rewriteList(title, items) {
  if (!items || !items.length) return null;
  return [h("h4", null, title), items.map((x) => h("div", { class: "rewrite" },
    h("p", { class: "now" }, h("b", null, "Now: "), x.current),
    h("p", { class: "new" }, h("b", null, "Suggested: "), x.suggested),
    x.why ? h("p", { class: "help" }, `For: ${x.why}`) : null,
    (x.flags || []).map((f) => h("p", { class: "warn" }, f)),
    copyButton(x.suggested)))];
}
function tipsSection(job) {
  const t = job.tips;
  if (job.kind !== "board") return null;
  if (!t) return [h("h3", null, "Tailor your resume"),
    h("p", { class: "help" }, job.score >= state.data.apply_min
      ? "Tips are made in the next daily run." : "Tips are made only for jobs worth applying.")];
  const chips = (list, cls) => h("div", { class: "row" }, list.map((k) => h("span", { class: `chip ${cls}` }, k)));
  return [
    h("h3", null, `Tailor your resume (${job.resume})`),
    t.match !== null ? h("p", null, h("b", null, `Keyword match: ${t.match}%`),
      ` (${t.have.length} of ${t.have.length + t.missing.length} key skills in the job are in your resume)`) : null,
    t.have.length ? [h("h4", null, "Already in your resume"), chips(t.have, "s3")] : null,
    t.add.length ? [h("h4", null, "Add to Skills, only if true"), chips(t.add, "s2")] : null,
    t.move_up.length ? [h("h4", null, "List these first in Skills"), chips(t.move_up, "")] : null,
    rewriteList("Experience: reword", t.experience),
    rewriteList("Projects: reword", t.projects),
    h("p", { class: "help" }, "Suggestions only reword what your resume already says. Lines marked in orange add something new: use them only if they are true."),
  ];
}

/* ---------- job detail ---------- */
function openJob(key) {
  const job = state.data.jobs.find((j) => j.key === key);
  if (!job) return;
  const st = state.status[key] || {};
  const url = safeUrl(job.url);
  const askBox = h("div");
  const apply = h("a", {
    class: "btn primary", href: url || "#", target: "_blank", rel: "noopener noreferrer", "aria-disabled": url ? null : "true",
    onclick: () => {
      if (!url) return;
      if (!["applied", "interview", "offer"].includes(st.stage))
        askBox.replaceChildren(h("div", { class: "ask" }, "Did you apply?",
          h("button", { class: "btn", onclick: () => { setStage(key, "applied"); openJob(key); render(); toast("Marked as applied"); } }, "Yes, mark Applied")));
    },
  }, job.kind === "alert" ? "Open job" : "Apply");
  const resumeBtn = h("button", {
    class: "btn", disabled: !job.resume, onclick: async () => {
      try {
        const blob = await source.resume(job.resume);
        const link = h("a", { href: URL.createObjectURL(blob), download: job.resume });
        document.body.append(link); link.click(); link.remove();
      } catch (e) { toast(e.message); }
    },
  }, job.resume ? "📄 Get resume" : "No resume");
  const note = h("textarea", { placeholder: "Notes: referral, recruiter name, test date…", "aria-label": "Notes" });
  note.value = st.note || "";
  note.addEventListener("change", () => setNote(key, note.value));

  $("sheet-body").replaceChildren(...nodes(
    h("h2", { id: "sheet-title" }, job.title),
    h("p", { class: "m" }, [job.company, job.places].filter(Boolean).join(" · ")),
    h("div", { class: "row" }, scoreBox(job), stabilityChip(job),
      job.years ? h("span", { class: "chip" }, `${job.years}+ years`) : null,
      job.salary ? h("span", { class: "chip" }, job.salary) : null,
      job.open === false ? h("span", { class: "chip closed" }, "Closed") : null),
    h("div", { class: "big-actions" }, apply, resumeBtn),
    job.resume ? h("p", { class: "help" }, `Send: ${job.resume}`) : null,
    askBox,
    h("h3", null, "Status"),
    h("div", { class: "stage-pick" }, STAGES.map((s) => h("button", {
      class: "toggle", "aria-pressed": String(st.stage === s),
      onclick: () => { setStage(key, s); openJob(key); render(); },
    }, STAGE_LABEL[s]))),
    h("h3", null, "Why this score"), h("p", null, job.reason),
    job.matched.length ? [h("h3", null, "You have"), h("p", null, job.matched.join(", "))] : null,
    job.missing.length ? [h("h3", null, "Gaps"), h("p", null, job.missing.join(", "))] : null,
    job.warnings.map((w) => h("p", { class: "warn" }, w)),
    tipsSection(job),
    h("h3", null, "Notes"), note,
    (st.history || []).length ? [h("h3", null, "History"),
      h("ul", { class: "history" }, st.history.map((x) => h("li", null, `${x.date}: ${STAGE_LABEL[x.stage] || x.stage}`)))] : null,
  ));
  $("sheet").hidden = false;
  $("close-sheet").focus();
}
function closeSheet() { $("sheet").hidden = true; }

/* ---------- render ---------- */
const TITLES = { today: "Today", all: "All jobs", tracker: "Tracker", settings: "Settings" };
function render() {
  $("title").textContent = TITLES[state.tab];
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-current", b.dataset.tab === state.tab ? "page" : "false"));
  let content;
  if (state.tab === "settings") content = viewSettings();
  else if (!state.data) content = [h("p", { class: "empty" }, "Loading…")];
  else content = { today: viewToday, all: viewAll, tracker: viewTracker }[state.tab]();
  $("view").replaceChildren(...nodes(content));
}

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => { state.tab = b.dataset.tab; render(); window.scrollTo(0, 0); }));
$("open-settings").addEventListener("click", () => { state.tab = "settings"; render(); });
$("refresh").addEventListener("click", load);
$("close-sheet").addEventListener("click", closeSheet);
$("sheet").addEventListener("click", (e) => { if (e.target === $("sheet")) closeSheet(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

/* Links straight to a screen or a job: #all, #tracker, #settings, #job=<key> (used by the email). */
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
