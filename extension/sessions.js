// Agent sessions: names and recent activity.
// A session is one T3 thread (or one MCP server process outside T3). Its
// label appears on the tab group, the page indicator, the approval windows
// and in the popup:
//   1. a name the user typed in the popup (chrome.storage.local "sessionNames"),
//   2. otherwise the T3 thread title sent by the MCP server,
//   3. otherwise "T3 <first 6 chars of the session id>".
// Activity (client, last tool, time, site) lives in chrome.storage.session:
// it survives service-worker restarts but not a Chrome restart.

const MAX_NAME = 60;
const MAX_GROUP_TITLE = 40;
const MAX_SAVED_NAMES = 100;

const meta = new Map(); // session -> { client, title, lastTool, lastAt, lastHost }
let userNames = {}; // session -> { name, at }
let loaded = null;
let saveTimer = null;

export function loadSessions() {
  loaded ||= (async () => {
    const [{ sessionMeta = {} }, { sessionNames = {} }] = await Promise.all([
      chrome.storage.session.get("sessionMeta"),
      chrome.storage.local.get("sessionNames"),
    ]);
    for (const [s, m] of Object.entries(sessionMeta)) if (!meta.has(s)) meta.set(s, m);
    userNames = sessionNames;
  })();
  return loaded;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "sessionNames" in changes) userNames = changes.sessionNames.newValue || {};
});

function saveMetaSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    chrome.storage.session.set({ sessionMeta: Object.fromEntries(meta) }).catch(() => {});
  }, 300);
}

export function shortId(session) {
  return String(session || "").replace(/^(t3-|mcp-)/, "").slice(0, 6);
}

// "claude-code" -> "Claude", "codex-mcp-client" -> "Codex"...
export function clientLabel(client) {
  const c = String(client || "");
  if (/claude/i.test(c)) return "Claude";
  if (/codex/i.test(c)) return "Codex";
  if (/opencode/i.test(c)) return "OpenCode";
  if (/cursor/i.test(c)) return "Cursor";
  if (/gemini|antigravity/i.test(c)) return "Gemini";
  if (!c || c === "unknown") return "";
  return c.slice(0, 20);
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function sessionName(session) {
  return userNames[session]?.name || meta.get(session)?.title || "";
}

// Full label: "Claude · Audit of the Chrome bridge".
export function sessionLabel(session) {
  const name = sessionName(session);
  if (!name) return `T3 ${shortId(session)}`;
  const client = clientLabel(meta.get(session)?.client);
  return client ? `${client} · ${name}` : name;
}

// Tab group titles share the tab strip, so they are shorter.
export function groupTitle(session) {
  return clip(sessionLabel(session), MAX_GROUP_TITLE);
}

// Called on every tool request. Returns true when the label changed.
export async function noteCall(ctx, tool, tabUrl) {
  await loadSessions();
  const before = sessionLabel(ctx.session);
  const m = meta.get(ctx.session) || {};
  if (ctx.client && ctx.client !== "unknown") m.client = ctx.client;
  if (ctx.sessionName) m.title = clip(String(ctx.sessionName), MAX_NAME);
  m.lastTool = tool;
  m.lastAt = Date.now();
  if (tabUrl !== undefined) {
    try {
      m.lastHost = new URL(tabUrl).hostname || m.lastHost;
    } catch {}
  }
  meta.set(ctx.session, m);
  saveMetaSoon();
  return sessionLabel(ctx.session) !== before;
}

export function sessionInfo(session) {
  const m = meta.get(session) || {};
  return {
    session,
    label: sessionLabel(session),
    name: sessionName(session),
    autoName: m.title || "",
    userNamed: !!userNames[session]?.name,
    client: clientLabel(m.client),
    shortId: shortId(session),
    lastTool: m.lastTool || "",
    lastAt: m.lastAt || 0,
    lastHost: m.lastHost || "",
  };
}

export function knownSessions() {
  return [...meta.keys()];
}

export async function renameSession(session, name) {
  await loadSessions();
  const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
  const names = { ...userNames };
  if (clean) names[session] = { name: clean, at: Date.now() };
  else delete names[session];
  // Keep the most recent names only.
  const entries = Object.entries(names).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_SAVED_NAMES);
  userNames = Object.fromEntries(entries);
  await chrome.storage.local.set({ sessionNames: userNames });
}

export function forgetSession(session) {
  meta.delete(session);
  saveMetaSoon();
}
