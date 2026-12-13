const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
document.documentElement.lang = chrome.i18n.getUILanguage();
for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);

$("version").textContent = `v${chrome.runtime.getManifest().version}`;
$("support").title = t("popupSupportHint");

let currentTab = null;
let sessions = [];
let settings = {};

// ---------- tabs (Sessions / Access) ----------
const TABS = ["sessions", "access"];
function selectTab(name) {
  for (const n of TABS) {
    $(`tab-${n}`).setAttribute("aria-selected", String(n === name));
    $(`tab-${n}`).tabIndex = n === name ? 0 : -1;
    $(`panel-${n}`).hidden = n !== name;
  }
  try {
    localStorage.setItem("popupTab", name);
  } catch {}
}
for (const n of TABS) {
  $(`tab-${n}`).addEventListener("click", () => selectTab(n));
  $(`tab-${n}`).addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const next = TABS[(TABS.indexOf(n) + 1) % TABS.length];
    selectTab(next);
    $(`tab-${next}`).focus();
  });
}
let savedTab = "sessions";
try {
  savedTab = localStorage.getItem("popupTab") || "sessions";
} catch {}
selectTab(TABS.includes(savedTab) ? savedTab : "sessions");

// ---------- helpers ----------
const plural = new Intl.PluralRules(chrome.i18n.getUILanguage());
function tabCount(n) {
  if (n === 0) return t("popupTabsNone");
  const form = plural.select(n);
  return t(form === "one" ? "popupTabsOne" : form === "few" ? "popupTabsFew" : "popupTabsMany", [String(n)]);
}

const rtf = new Intl.RelativeTimeFormat(chrome.i18n.getUILanguage(), { numeric: "auto" });
function ago(ts) {
  if (!ts) return "";
  const s = Math.round((ts - Date.now()) / 1000);
  if (s > -45) return rtf.format(Math.min(s, 0), "second");
  const m = Math.round(s / 60);
  if (m > -60) return rtf.format(m, "minute");
  return rtf.format(Math.round(m / 60), "hour");
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// ---------- status ----------
async function renderStatus() {
  const st = (await send({ type: "get_status" })) || { connected: false };
  const state = settings.paused ? "paused" : st.connected ? "ok" : "off";
  $("statusCard").dataset.state = state;
  $("status").textContent = t(state === "paused" ? "popupPaused" : state === "ok" ? "popupConnected" : "popupDisconnected");

  const detail = $("statusDetail");
  detail.replaceChildren();
  if (state === "paused") {
    detail.textContent = t("popupPausedDetail");
  } else if (state === "off") {
    detail.textContent = t("popupDisconnectedDetail");
  } else {
    const active = sessions.filter((s) => s.tabCount > 0 || Date.now() - s.lastAt < 15 * 60_000).length;
    detail.append(t("popupSessionsCount", [String(active)]));
    if (settings.mode === "allow_all" || settings.mode === "full") {
      const chip = document.createElement("span");
      chip.className = `chip ${settings.mode === "full" ? "danger" : "warn"}`;
      chip.textContent = t(settings.mode === "full" ? "popupModeFull" : "popupModeAll");
      detail.append(" · ", chip);
    }
  }
  $("stop").hidden = !!settings.paused;
  $("resume").hidden = !settings.paused;
}

// ---------- current tab ----------
async function renderCurrentTab() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const shareable = !!currentTab && /^https?:/.test(currentTab.url || "");
  const host = shareable ? hostOf(currentTab.url) : "";
  $("tabTitle").textContent = currentTab?.title || currentTab?.url || "";
  $("tabHost").textContent = host;
  $("siteMark").textContent = (host.replace(/^www\./, "")[0] || "·").toUpperCase();
  const note = $("tabNote");
  note.hidden = true;
  if (!shareable) {
    note.textContent = t("popupShareUnsupported");
    note.hidden = false;
  }
  return shareable;
}

// ---------- sessions ----------
async function renderSessions() {
  sessions = (await send({ type: "list_sessions" })) || [];
  const shareable = currentTab && /^https?:/.test(currentTab.url || "");
  const list = $("sessions");
  list.replaceChildren();
  $("noSessions").hidden = sessions.length > 0;

  // Which session already has the current tab?
  const owner = currentTab ? sessions.find((s) => s.tabIds?.includes(currentTab.id)) : null;
  if (owner) {
    $("tabNote").textContent = t("popupInGroup", [owner.label]);
    $("tabNote").hidden = false;
  }

  const tpl = $("sessionTpl");
  for (const s of sessions) {
    const li = tpl.content.firstElementChild.cloneNode(true);
    if (owner?.session === s.session) li.classList.add("owns-tab");
    li.querySelector(".client").textContent = s.client;
    li.querySelector(".name").textContent = s.name || `T3 ${s.shortId}`;
    li.querySelector(".name").title = s.name || "";

    const meta = [tabCount(s.tabCount)];
    if (s.lastAt) {
      const what = document.createElement("span");
      const code = document.createElement("code");
      code.textContent = s.lastTool;
      what.append(code);
      if (s.lastHost) what.append(` · ${s.lastHost}`);
      what.append(` · ${ago(s.lastAt)}`);
      li.querySelector(".session-meta").append(meta.join(""), " · ", what);
    } else {
      li.querySelector(".session-meta").textContent = meta.join("");
    }

    // Rename
    const renameBtn = li.querySelector(".rename");
    const form = li.querySelector(".rename-form");
    const input = li.querySelector(".rename-input");
    renameBtn.title = t("popupRename");
    renameBtn.setAttribute("aria-label", `${t("popupRename")}: ${s.label}`);
    input.setAttribute("aria-label", t("popupRename"));
    input.placeholder = s.autoName || `T3 ${s.shortId}`;
    li.querySelector(".rename-hint").textContent = t(s.autoName ? "popupRenameHint" : "popupRenameHintNoTitle");
    renameBtn.addEventListener("click", () => {
      form.hidden = !form.hidden;
      if (!form.hidden) {
        input.value = s.userNamed ? s.name : "";
        input.focus();
      }
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        form.hidden = true;
        renameBtn.focus();
      }
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      await send({ type: "rename_session", session: s.session, name: input.value });
      await renderSessions();
    });

    // Share the current tab
    const share = li.querySelector(".share");
    share.textContent = t("popupShareTo");
    share.hidden = !shareable || owner?.session === s.session;
    share.addEventListener("click", async () => {
      const r = await send({ type: "share_tab_with_session", session: s.session, tabId: currentTab.id });
      $("shareMsg").textContent = r?.ok ? t("popupShared", [s.label]) : t("popupError", [r?.error || "?"]);
      await refresh();
    });

    // Show tabs
    const show = li.querySelector(".show");
    show.textContent = t("popupShowTabs");
    show.hidden = !s.tabCount;
    show.addEventListener("click", async () => {
      await send({ type: "focus_session", session: s.session });
      window.close();
    });

    // Release tabs
    const release = li.querySelector(".release");
    release.textContent = t("popupRelease");
    release.title = t("popupReleaseHint");
    release.hidden = !s.tabCount;
    release.addEventListener("click", async () => {
      await send({ type: "release_session", session: s.session });
      $("shareMsg").textContent = t("popupReleased", [s.label]);
      await refresh();
    });

    list.append(li);
  }
}

// ---------- access ----------
function renderAccess() {
  const mode = settings.mode || "ask";
  for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === mode;
  renderMode(mode);
  $("blocked").value = (settings.blockedPatterns || []).join("\n");
  $("blocked").placeholder = t("popupBlockedPlaceholder");

  const sites = Object.entries(settings.allowedSites || {});
  const list = $("sites");
  list.replaceChildren();
  if (!sites.length) {
    const li = document.createElement("li");
    li.className = "empty-line";
    li.textContent = t("popupNoSites");
    list.append(li);
  }
  for (const [host, grant] of sites) {
    const li = document.createElement("li");
    const left = document.createElement("span");
    left.className = "site-left";
    const name = document.createElement("code");
    name.textContent = host;
    left.append(name);
    if (grant.js) {
      const js = document.createElement("span");
      js.className = "site-js";
      js.textContent = t("popupSiteJs");
      left.append(js);
    }
    const rm = document.createElement("button");
    rm.textContent = t("popupRemove");
    rm.setAttribute("aria-label", `${t("popupRemove")}: ${host}`);
    rm.addEventListener("click", async () => {
      const cur = (await chrome.storage.local.get("allowedSites")).allowedSites || {};
      delete cur[host];
      await chrome.storage.local.set({ allowedSites: cur });
    });
    li.append(left, rm);
    list.append(li);
  }
}

// Full access turns javascript_tool on everywhere, so the checkbox has no effect then.
// "Without asking" exists only for "Allow all sites" with JavaScript on.
function renderMode(mode) {
  const full = mode === "full";
  $("fullWarning").hidden = !full;
  $("js").disabled = full;
  $("js").checked = full || !!settings.jsEnabled;
  $("jsNoPromptRow").hidden = !(mode === "allow_all" && settings.jsEnabled);
  $("jsNoPrompt").checked = !!settings.jsNoPrompt;
}

for (const r of document.querySelectorAll('input[name="mode"]')) {
  r.addEventListener("change", async () => {
    if (!r.checked) return;
    await chrome.storage.local.set({ mode: r.value });
  });
}
$("js").addEventListener("change", () => chrome.storage.local.set({ jsEnabled: $("js").checked }));
$("jsNoPrompt").addEventListener("change", () => chrome.storage.local.set({ jsNoPrompt: $("jsNoPrompt").checked }));
$("save").addEventListener("click", async () => {
  const blockedPatterns = $("blocked").value.split("\n").map((l) => l.trim()).filter(Boolean);
  await chrome.storage.local.set({ blockedPatterns });
  $("saved").textContent = t("popupSaved");
  setTimeout(() => ($("saved").textContent = ""), 1500);
});

// ---------- stop / resume ----------
$("stop").addEventListener("click", async () => {
  await send({ type: "user_stop" });
});
$("resume").addEventListener("click", async () => {
  await chrome.storage.local.set({ paused: false });
  send({ type: "settings_changed" });
  send({ type: "reconnect" });
});

// ---------- refresh ----------
async function loadSettings() {
  settings = await chrome.storage.local.get(["mode", "jsEnabled", "jsNoPrompt", "allowedSites", "blockedPatterns", "paused"]);
}

async function refresh() {
  await loadSettings();
  await renderCurrentTab();
  await renderSessions();
  await renderStatus();
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  await loadSettings();
  if ("paused" in changes || "mode" in changes) await renderStatus();
  if ("mode" in changes || "jsEnabled" in changes || "jsNoPrompt" in changes || "allowedSites" in changes) renderAccess();
  if ("sessionNames" in changes) await renderSessions();
});

await refresh();
renderAccess();
// Live "last action" while the popup is open.
setInterval(async () => {
  if (document.querySelector(".rename-form:not([hidden])")) return;
  await renderSessions();
  await renderStatus();
}, 3000);
