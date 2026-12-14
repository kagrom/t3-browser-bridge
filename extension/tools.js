// Tool implementations. Input goes through the Chrome DevTools Protocol
// (chrome.debugger), page reading through the page-reader content script.
import { checkPermission, isNeutralUrl, settings, grantSession, revokeSession, hostOf, isBlocked, isFullAccess, fromExtensionPage } from "./settings.js";
import { pressKeys } from "./keys.js";
import { loadSessions, noteCall, sessionLabel, groupTitle, sessionInfo, knownSessions, renameSession, clientLabel, forgetSession } from "./sessions.js";
import { USE_GROUPS } from "./browser.js";

const GROUP_COLOR = "purple";
const MAX_IMAGE_WIDTH = 1568;
const LOG_LIMIT = 1000;

const attached = new Map(); // tabId -> { console: [], network: Map, dialogs: [] }
const imageScale = new Map(); // tabId -> image px per CSS px of the last screenshot
const sessionGroups = new Map(); // session -> groupId (mirrored in storage.session)
// Browsers without working tab groups (Opera): session -> Set of tab ids.
const sessionLists = new Map();
const busy = new Map(); // tabId -> timeout for hiding the indicator

// ---------- helpers ----------
const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ isError: true, content: [{ type: "text", text }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Loaded once per service-worker start; concurrent calls share the same read,
// so a slow read cannot overwrite groups created in the meantime.
let groupsLoaded = null;
function loadGroups() {
  groupsLoaded ||= chrome.storage.session.get(["groups", "tabLists"]).then(
    ({ groups = {}, tabLists = {} }) => {
      for (const [s, g] of Object.entries(groups)) if (!sessionGroups.has(s)) sessionGroups.set(s, g);
      for (const [s, ids] of Object.entries(tabLists)) if (!sessionLists.has(s)) sessionLists.set(s, new Set(ids));
    },
    (err) => {
      groupsLoaded = null;
      throw err;
    },
  );
  return groupsLoaded;
}

// A tab that is loading has its new address in pendingUrl and may still show
// the old one (or "") in url: both must be allowed.
async function checkTab(tab, kind, ctx) {
  const urls = [...new Set([tab.url, tab.pendingUrl].filter(Boolean))];
  if (!urls.length) urls.push("");
  for (const url of urls) {
    const denied = await checkPermission(url, kind, ctx);
    if (denied) return denied;
  }
  return null;
}

const tabIsBlocked = (tab) => isBlocked(tab?.url || "") || isBlocked(tab?.pendingUrl || "");

async function saveGroups() {
  await chrome.storage.session.set({
    groups: Object.fromEntries(sessionGroups),
    tabLists: Object.fromEntries([...sessionLists].map(([s, ids]) => [s, [...ids]])),
  });
}

async function groupFor(session) {
  await loadGroups();
  const gid = sessionGroups.get(session);
  if (gid === undefined) return null;
  try {
    await chrome.tabGroups.get(gid);
    return gid;
  } catch {
    sessionGroups.delete(session);
    await saveGroups();
    return null;
  }
}

// ---------- the session's tabs: a tab group, or a list where groups do not work ----------
async function sessionTabs(session) {
  if (USE_GROUPS) {
    const gid = await groupFor(session);
    return gid === null ? [] : chrome.tabs.query({ groupId: gid });
  }
  await loadGroups();
  const ids = sessionLists.get(session);
  if (!ids) return [];
  const tabs = (await chrome.tabs.query({})).filter((t) => ids.has(t.id));
  if (tabs.length !== ids.size) {
    if (tabs.length) sessionLists.set(session, new Set(tabs.map((t) => t.id)));
    else sessionLists.delete(session);
    await saveGroups();
  }
  return tabs;
}

async function inSession(session, tab) {
  if (USE_GROUPS) {
    const gid = await groupFor(session);
    return gid !== null && tab.groupId === gid;
  }
  await loadGroups();
  return !!sessionLists.get(session)?.has(tab.id);
}

// Window that holds the session's tabs, or null.
async function sessionWindow(session) {
  if (USE_GROUPS) {
    const gid = await groupFor(session);
    return gid === null ? null : (await chrome.tabGroups.get(gid)).windowId;
  }
  const [first] = await sessionTabs(session);
  return first ? first.windowId : null;
}

// Tab groups: joins the session's group (moving to its window) or starts it.
async function addToSession(session, tab) {
  if (!USE_GROUPS) {
    await loadGroups();
    if (!sessionLists.has(session)) sessionLists.set(session, new Set());
    sessionLists.get(session).add(tab.id);
    await saveGroups();
    return;
  }
  const gid = await groupFor(session);
  if (gid !== null) {
    await chrome.tabs.group({ tabIds: [tab.id], groupId: gid });
    return;
  }
  const newGid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  await chrome.tabGroups.update(newGid, { title: groupTitle(session), color: GROUP_COLOR, collapsed: false });
  sessionGroups.set(session, newGid);
  await saveGroups();
}

// The session's window, else a normal window of the user (focused first).
async function targetWindowId(session) {
  const own = await sessionWindow(session);
  if (own) return own;
  const wins = await chrome.windows.getAll({ windowTypes: ["normal"] });
  return (wins.find((w) => w.focused) || wins.find((w) => w.state !== "minimized") || wins[0])?.id ?? null;
}

async function createTabInGroup(session, url) {
  const target = url || "about:blank";
  const windowId = await targetWindowId(session);
  let tab = null;
  if (windowId !== null) {
    try {
      tab = await chrome.tabs.create({ url: target, active: false, windowId });
    } catch (err) {
      if (!/window/i.test(String(err?.message))) throw err;
    }
  }
  if (!tab) {
    // The browser runs without a usable window (common on macOS, where closing
    // the last window keeps the app running): open one in the background.
    const win = await chrome.windows.create({ url: target, focused: false, type: "normal" });
    tab = win.tabs[0];
  }
  await addToSession(session, tab);
  return tab;
}

// ---------- sharing a tab the user already has open ----------
// Moves the tab into the session's group (creating the group around it if
// needed) and approves its site for this session: the user picked it.
export async function adoptTab(session, tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tabIsBlocked(tab)) throw new Error(`The user blocked ${hostOf(tab.url || tab.pendingUrl)} in T3 Browser Bridge.`);
  await addToSession(session, tab);
  grantSession(session, hostOf(tab.url || ""));
  return chrome.tabs.get(tabId);
}

// Keep the tab group title in step with the session label.
async function retitleGroup(session) {
  if (!USE_GROUPS) return;
  const gid = await groupFor(session);
  if (gid === null) return;
  const title = groupTitle(session);
  const g = await chrome.tabGroups.get(gid).catch(() => null);
  if (g && g.title !== title) await chrome.tabGroups.update(gid, { title }).catch(() => {});
}

// Renaming the tab group in Chrome's tab strip renames the session.
chrome.tabGroups?.onUpdated.addListener(async (group) => {
  await loadGroups();
  await loadSessions();
  const session = [...sessionGroups].find(([, gid]) => gid === group.id)?.[0];
  if (!session || !group.title || group.title === groupTitle(session)) return;
  const prefix = `${clientLabel(sessionInfo(session).client)} · `;
  const name = group.title.startsWith(prefix) ? group.title.slice(prefix.length) : group.title;
  await renameSession(session, name);
  await retitleGroup(session);
});

const RECENT_MS = 2 * 60 * 60 * 1000;

// Sessions for the popup: those with a tab group and those active recently.
export async function listSessions() {
  await loadGroups();
  await loadSessions();
  const ids = new Set([...sessionGroups.keys(), ...sessionLists.keys()]);
  for (const s of knownSessions()) if (Date.now() - (sessionInfo(s).lastAt || 0) < RECENT_MS) ids.add(s);
  const out = [];
  for (const session of ids) {
    const tabs = await sessionTabs(session);
    out.push({ ...sessionInfo(session), tabCount: tabs.length, hasGroup: tabs.length > 0, tabIds: tabs.map((t) => t.id) });
  }
  return out.sort((a, b) => b.lastAt - a.lastAt);
}

// Popup: bring the session's tabs to the front.
async function focusSession(session) {
  const [tab] = await sessionTabs(session);
  if (!tab) return false;
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return true;
}

// Popup: give the session's tabs back to the user, like dragging them out of
// the group. The agent keeps working only in new tabs, and in "ask" mode it
// needs a new approval for sites approved for this session only.
async function releaseSession(session) {
  const tabs = await sessionTabs(session);
  for (const t of tabs) {
    if (attached.has(t.id)) {
      attached.delete(t.id);
      await chrome.debugger.detach({ tabId: t.id }).catch(() => {});
    }
    hideIndicator(t.id, 0);
  }
  if (USE_GROUPS && tabs.length) await chrome.tabs.ungroup(tabs.map((t) => t.id)).catch(() => {});
  sessionGroups.delete(session);
  sessionLists.delete(session);
  await saveGroups();
  revokeSession(session);
  forgetSession(session);
}

const pendingShares = new Map(); // requestId -> finish(tabIds | null)
const SHARE_TIMEOUT_MS = 120_000;

// Resolves to the tab ids the user picked (in the picker's order), or null.
async function requestUserTabs(ctx, reason) {
  const id = crypto.randomUUID();
  const params = new URLSearchParams({ id, client: ctx.label || ctx.client || "", reason: String(reason || "").slice(0, 200) });
  // The picker warns when tabs from other windows would move to the group's
  // window. Without tab groups (Opera) shared tabs stay where they are.
  if (USE_GROUPS) {
    const windowId = await sessionWindow(ctx.session).catch(() => null);
    if (windowId !== null) params.set("groupWindow", String(windowId));
  } else {
    params.set("moves", "0");
  }
  return new Promise((resolve) => {
    let winId = null;
    const timer = setTimeout(() => finish(null), SHARE_TIMEOUT_MS);
    const onClosed = (wid) => {
      if (wid === winId) finish(null);
    };
    function finish(tabIds) {
      if (!pendingShares.has(id)) return;
      pendingShares.delete(id);
      clearTimeout(timer);
      chrome.windows.onRemoved.removeListener(onClosed);
      if (winId !== null) chrome.windows.remove(winId).catch(() => {});
      resolve(tabIds);
    }
    pendingShares.set(id, finish);
    chrome.windows.onRemoved.addListener(onClosed);
    chrome.windows
      .create({ url: chrome.runtime.getURL(`share.html?${params}`), type: "popup", width: 520, height: 560, focused: true })
      .then((win) => {
        winId = win.id;
        if (!pendingShares.has(id)) chrome.windows.remove(win.id).catch(() => {});
      })
      .catch(() => finish(null));
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The popup and the tab picker are extension pages; content scripts may not use these.
  if (!fromExtensionPage(sender)) return;
  if (msg?.type === "share_decision") {
    const tabIds = Array.isArray(msg.tabIds) ? msg.tabIds.filter((x) => typeof x === "number") : [];
    pendingShares.get(msg.id)?.(tabIds.length ? tabIds : null);
    return;
  }
  if (msg?.type === "list_sessions") {
    listSessions().then(sendResponse, () => sendResponse([]));
    return true;
  }
  if (msg?.type === "rename_session") {
    renameSession(msg.session, msg.name)
      .then(() => retitleGroup(msg.session))
      .then(() => sendResponse({ ok: true, label: sessionLabel(msg.session) }), (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg?.type === "focus_session") {
    focusSession(msg.session).then((ok) => sendResponse({ ok }), () => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === "release_session") {
    releaseSession(msg.session).then(() => sendResponse({ ok: true }), (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg?.type === "share_tab_with_session") {
    adoptTab(msg.session, msg.tabId).then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: String(err?.message || err) }),
    );
    return true;
  }
});

async function ownedTab(tabId, session) {
  if (typeof tabId !== "number") throw new Error("tabId is required. Call tabs_context_mcp first.");
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error(`Tab ${tabId} does not exist. Call tabs_context_mcp to get current tab ids.`);
  }
  // Full access: any open tab, not only the session's group.
  if (isFullAccess()) return tab;
  if (!(await inSession(session, tab))) {
    throw new Error(`Tab ${tabId} is not in this session's tab group. Use tabs_context_mcp / tabs_create_mcp.`);
  }
  return tab;
}

function describeTabs(tabs) {
  return tabs.map((t) => `- tabId ${t.id}${t.active ? " (active)" : ""}: ${t.title || "(no title)"} - ${t.url || t.pendingUrl || ""}`).join("\n");
}

// ---------- debugger ----------
// Parallel calls on one tab share a single attach (a second attach would fail).
const attaching = new Map(); // tabId -> Promise
function attach(tabId) {
  if (attached.has(tabId)) return Promise.resolve();
  if (!attaching.has(tabId)) attaching.set(tabId, attachNow(tabId).finally(() => attaching.delete(tabId)));
  return attaching.get(tabId);
}

async function attachNow(tabId) {
  await chrome.debugger.attach({ tabId }, "1.3");
  attached.set(tabId, { console: [], network: new Map(), dialogs: [], fileChooser: null });
  await Promise.all([
    cdp(tabId, "Page.enable"),
    cdp(tabId, "Runtime.enable"),
    cdp(tabId, "Network.enable"),
    cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}),
  ]);
}

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

export async function detachAll() {
  for (const tabId of [...attached.keys()]) {
    attached.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    hideIndicator(tabId, 0);
  }
}

export function onTabRemoved(tabId) {
  attached.delete(tabId);
  imageScale.delete(tabId);
  let changed = false;
  for (const [session, ids] of sessionLists) {
    if (!ids.delete(tabId)) continue;
    changed = true;
    if (!ids.size) sessionLists.delete(session);
  }
  if (changed) saveGroups().catch(() => {});
}

export function onDebuggerDetach(source) {
  attached.delete(source.tabId);
}

export function onDebuggerEvent(source, method, params) {
  const st = attached.get(source.tabId);
  if (!st) return;
  if (method === "Runtime.consoleAPICalled") {
    const text = (params.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ");
    pushLimited(st.console, { level: params.type, text, ts: params.timestamp });
  } else if (method === "Runtime.exceptionThrown") {
    const d = params.exceptionDetails || {};
    pushLimited(st.console, { level: "exception", text: d.exception?.description || d.text, ts: params.timestamp });
  } else if (method === "Network.requestWillBeSent") {
    st.network.set(params.requestId, { method: params.request.method, url: params.request.url, type: params.type, status: "pending" });
    if (st.network.size > LOG_LIMIT) st.network.delete(st.network.keys().next().value);
  } else if (method === "Network.responseReceived") {
    const r = st.network.get(params.requestId);
    if (r) r.status = params.response.status;
  } else if (method === "Network.loadingFailed") {
    const r = st.network.get(params.requestId);
    if (r) r.status = `failed (${params.errorText})`;
  } else if (method === "Page.fileChooserOpened") {
    // Only while an agent click is intercepting choosers (see clickAndCatchChooser).
    st.fileChooser = { backendNodeId: params.backendNodeId, multiple: params.mode === "selectMultiple", ts: Date.now() };
  } else if (method === "Page.javascriptDialogOpening") {
    // Dialogs block the page. Accept alerts, dismiss confirm/prompt, and tell the agent.
    const accept = params.type === "alert" || params.type === "beforeunload";
    cdp(source.tabId, "Page.handleJavaScriptDialog", { accept }).catch(() => {});
    st.dialogs.push(`A ${params.type} dialog ("${String(params.message).slice(0, 200)}") was ${accept ? "accepted" : "dismissed"} automatically.`);
  }
}

function pushLimited(arr, item) {
  arr.push(item);
  if (arr.length > LOG_LIMIT) arr.shift();
}

function dialogNotes(tabId) {
  const st = attached.get(tabId);
  if (!st?.dialogs.length) return "";
  const notes = st.dialogs.splice(0).join("\n");
  return `\n${notes}`;
}

// ---------- page reader ----------
async function inPage(tabId, fn, args = []) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content/page-reader.js"],
  }).then(() =>
    chrome.scripting.executeScript({ target: { tabId }, func: fn, args }),
  );
  return result;
}

// ---------- indicator ----------
async function showIndicator(tabId, session) {
  clearTimeout(busy.get(tabId));
  busy.delete(tabId);
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content/indicator.js"] });
    await chrome.tabs.sendMessage(tabId, { type: "indicator_show", label: chrome.i18n.getMessage("indicatorLabel", [sessionLabel(session)]) });
  } catch {
    // Pages like chrome:// cannot show it; ignore.
  }
}

function hideIndicator(tabId, delayMs = 4000) {
  clearTimeout(busy.get(tabId));
  busy.set(
    tabId,
    setTimeout(() => {
      busy.delete(tabId);
      chrome.tabs.sendMessage(tabId, { type: "indicator_hide" }).catch(() => {});
    }, delayMs),
  );
}

// ---------- screenshots ----------
async function screenshot(tabId, clip) {
  await attach(tabId);
  const tab = await chrome.tabs.get(tabId);
  // Background tabs do not paint; a tiny screencast keeps frames coming.
  let screencast = false;
  if (!tab.active) {
    await cdp(tabId, "Page.startScreencast", { format: "jpeg", maxWidth: 16, maxHeight: 16, everyNthFrame: 1 }).catch(() => {});
    screencast = true;
  }
  try {
    const metrics = await cdp(tabId, "Page.getLayoutMetrics");
    const vv = metrics.cssVisualViewport;
    const params = { format: "png", captureBeyondViewport: false };
    if (clip) params.clip = { x: vv.pageX + clip.x, y: vv.pageY + clip.y, width: clip.width, height: clip.height, scale: 1 };
    const shot = await withTimeout(cdp(tabId, "Page.captureScreenshot", params), 10_000, "Screenshot timed out.");
    // No fetch(): the extension CSP has connect-src 'none'.
    const blob = new Blob([Uint8Array.from(atob(shot.data), (c) => c.charCodeAt(0))], { type: "image/png" });
    const bmp = await createImageBitmap(blob);
    const cssW = clip ? clip.width : vv.clientWidth;
    const cssH = clip ? clip.height : vv.clientHeight;
    if (!(cssW > 0 && cssH > 0)) {
      bmp.close();
      throw new Error("The page has no visible area (minimized window or zero-size zoom region).");
    }
    // Full screenshots: 1 image px = 1 CSS px (or smaller for wide screens).
    let scale = clip ? bmp.width / cssW : Math.min(1, MAX_IMAGE_WIDTH / cssW);
    const w = Math.round(cssW * scale);
    const h = Math.round(cssH * scale);
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const out = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
    if (!clip) imageScale.set(tabId, scale);
    return { data: await blobToBase64(out), width: w, height: h, scale };
  } finally {
    if (screencast) cdp(tabId, "Page.stopScreencast").catch(() => {});
  }
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function withTimeout(p, ms, msg) {
  return Promise.race([p, sleep(ms).then(() => Promise.reject(new Error(msg)))]);
}

// ---------- input ----------
const MOD_BITS = { alt: 1, option: 1, ctrl: 2, control: 2, cmd: 4, meta: 4, command: 4, shift: 8 };
function modifierMask(spec) {
  if (!spec) return 0;
  return spec.toLowerCase().split(/[+\s]+/).reduce((m, k) => m | (MOD_BITS[k] || 0), 0);
}

async function targetPoint(tabId, args) {
  if (args.ref) {
    const r = await inPage(tabId, (ref) => window.__t3BridgeReader.locate(ref), [args.ref]);
    if (!r || r.error) throw new Error(r?.error || `Element ${args.ref} not found.`);
    return { x: r.x, y: r.y };
  }
  if (Array.isArray(args.coordinate)) {
    const s = imageScale.get(tabId) || 1;
    return { x: args.coordinate[0] / s, y: args.coordinate[1] / s };
  }
  throw new Error("Give ref or coordinate.");
}

async function mouse(tabId, type, x, y, extra = {}) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type, x, y, ...extra });
}

async function click(tabId, { x, y }, button, count, modifiers) {
  await mouse(tabId, "mouseMoved", x, y, { modifiers });
  for (let i = 1; i <= count; i++) {
    await mouse(tabId, "mousePressed", x, y, { button, clickCount: i, modifiers });
    await mouse(tabId, "mouseReleased", x, y, { button, clickCount: i, modifiers });
  }
}

// Agent clicks intercept file choosers: a native file dialog would block
// the agent, and it cannot operate it anyway. Interception is on only for
// the moment of the click, so the user's own clicks still open the dialog.
const CHOOSER_GRACE_MS = 100;
const CHOOSER_TTL_MS = 5 * 60_000;
const CHOOSER_NOTE = "\nThe click opened a file chooser (not shown to the user). To pick files, call file_upload with paths and no ref.";

async function clickAndCatchChooser(tabId, point, button = "left", count = 1, modifiers = 0) {
  const st = attached.get(tabId);
  st.fileChooser = null;
  const intercept = button === "left" && (await cdp(tabId, "Page.setInterceptFileChooserDialog", { enabled: true }).then(() => true, () => false));
  try {
    await click(tabId, point, button, count, modifiers);
    await sleep(150);
    for (let t = 0; intercept && !st.fileChooser && t < CHOOSER_GRACE_MS; t += 50) await sleep(50);
  } finally {
    if (intercept) await cdp(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
  }
  return st.fileChooser;
}

async function computer(args, ctx) {
  const tabId = args.tabId;
  const tab = await ownedTab(tabId, ctx.session);
  const denied = await checkTab(tab, "site", ctx);
  if (denied) return fail(denied);
  await attach(tabId);
  const mods = modifierMask(args.modifiers);
  const a = args.action;

  switch (a) {
    case "screenshot": {
      // Hide the indicator so it does not cover page content in the image.
      await chrome.tabs.sendMessage(tabId, { type: "indicator_hide", delayMs: 0 }).catch(() => {});
      await sleep(50);
      const img = await screenshot(tabId).finally(() => showIndicator(tabId, ctx.session));
      return {
        content: [
          { type: "image", data: img.data, mimeType: "image/jpeg" },
          { type: "text", text: `Screenshot ${img.width}x${img.height} of tab ${tabId}. Coordinates for clicks use this image.${dialogNotes(tabId)}` },
        ],
      };
    }
    case "zoom": {
      const [x0, y0, x1, y1] = args.region || [];
      if ([x0, y0, x1, y1].some((v) => typeof v !== "number") || x1 <= x0 || y1 <= y0) return fail("zoom needs region [x0, y0, x1, y1].");
      const s = imageScale.get(tabId) || 1;
      const img = await screenshot(tabId, { x: x0 / s, y: y0 / s, width: (x1 - x0) / s, height: (y1 - y0) / s });
      return { content: [{ type: "image", data: img.data, mimeType: "image/jpeg" }] };
    }
    case "left_click":
    case "right_click":
    case "double_click":
    case "triple_click": {
      const p = await targetPoint(tabId, args);
      const button = a === "right_click" ? "right" : "left";
      const count = a === "double_click" ? 2 : a === "triple_click" ? 3 : 1;
      const chooser = await clickAndCatchChooser(tabId, p, button, count, mods);
      return ok(`${a} at (${Math.round(p.x)}, ${Math.round(p.y)})${args.ref ? ` on ${args.ref}` : ""}.${chooser ? CHOOSER_NOTE : ""}${dialogNotes(tabId)}`);
    }
    case "hover": {
      const p = await targetPoint(tabId, args);
      await mouse(tabId, "mouseMoved", p.x, p.y, { modifiers: mods });
      return ok(`Hovered at (${Math.round(p.x)}, ${Math.round(p.y)}).`);
    }
    case "left_click_drag": {
      if (!Array.isArray(args.start_coordinate)) return fail("left_click_drag needs start_coordinate and coordinate.");
      const s = imageScale.get(tabId) || 1;
      const from = { x: args.start_coordinate[0] / s, y: args.start_coordinate[1] / s };
      const to = await targetPoint(tabId, args);
      await mouse(tabId, "mouseMoved", from.x, from.y);
      await mouse(tabId, "mousePressed", from.x, from.y, { button: "left", clickCount: 1 });
      for (let i = 1; i <= 10; i++) {
        await mouse(tabId, "mouseMoved", from.x + ((to.x - from.x) * i) / 10, from.y + ((to.y - from.y) * i) / 10, { button: "left", buttons: 1 });
      }
      await mouse(tabId, "mouseReleased", to.x, to.y, { button: "left", clickCount: 1 });
      return ok("Dragged.");
    }
    case "type": {
      if (typeof args.text !== "string") return fail('type needs "text".');
      if (args.ref || args.coordinate) await click(tabId, await targetPoint(tabId, args), "left", 1, 0);
      await cdp(tabId, "Input.insertText", { text: args.text });
      return ok(`Typed ${args.text.length} characters.${dialogNotes(tabId)}`);
    }
    case "key": {
      if (!args.text) return fail('key needs "text", e.g. "Enter" or "cmd+a".');
      const repeat = Math.min(Math.max(1, args.repeat || 1), 100);
      for (let i = 0; i < repeat; i++) await pressKeys((m, p) => cdp(tabId, m, p), args.text);
      return ok(`Pressed ${args.text}${repeat > 1 ? ` x${repeat}` : ""}.${dialogNotes(tabId)}`);
    }
    case "scroll": {
      const metrics = await cdp(tabId, "Page.getLayoutMetrics");
      const vv = metrics.cssVisualViewport;
      const p = args.ref || args.coordinate ? await targetPoint(tabId, args) : { x: vv.clientWidth / 2, y: vv.clientHeight / 2 };
      const amount = (args.scroll_amount || 3) * 100;
      const dir = args.scroll_direction || "down";
      const deltaX = dir === "left" ? -amount : dir === "right" ? amount : 0;
      const deltaY = dir === "up" ? -amount : dir === "down" ? amount : 0;
      await mouse(tabId, "mouseWheel", p.x, p.y, { deltaX, deltaY });
      await sleep(300);
      return ok(`Scrolled ${dir} by ${amount}px.`);
    }
    case "scroll_to": {
      if (!args.ref) return fail("scroll_to needs ref.");
      await targetPoint(tabId, args);
      return ok(`Scrolled ${args.ref} into view.`);
    }
    case "wait": {
      const secs = Math.min(Math.max(0, args.duration ?? 1), 10);
      await sleep(secs * 1000);
      return ok(`Waited ${secs} s.`);
    }
    default:
      return fail(`Unknown action: ${a}`);
  }
}

// ---------- file upload ----------
// Main-world search for file inputs, through open shadow roots and
// same-origin iframes (page-reader only sees the main frame's isolated world).
const FIND_FILE_INPUTS = `(() => {
  const out = [];
  const walk = (root) => {
    for (const n of root.querySelectorAll("*")) {
      if (n.tagName === "INPUT" && (n.getAttribute("type") || "").toLowerCase() === "file") out.push(n);
      if (n.shadowRoot) walk(n.shadowRoot);
      if (n.tagName === "IFRAME") { try { if (n.contentDocument) walk(n.contentDocument); } catch {} }
    }
  };
  walk(document);
  return out;
})()`;

async function evalElement(tabId, expression) {
  const res = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: false });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  return res.result;
}

async function fileInputInfo(tabId, objectId) {
  const r = await cdp(tabId, "Runtime.callFunctionOn", {
    objectId,
    returnByValue: true,
    functionDeclaration: "function () { return { multiple: this.multiple, accept: this.accept, files: [...(this.files || [])].map((f) => f.name) }; }",
  });
  return r.result.value;
}

async function setFiles(tabId, objectId, paths) {
  const info = await fileInputInfo(tabId, objectId);
  if (paths.length > 1 && !info.multiple) throw new Error(`This file input accepts one file; got ${paths.length}.`);
  await cdp(tabId, "DOM.setFileInputFiles", { files: paths, objectId });
  const after = await fileInputInfo(tabId, objectId);
  return `${after.files.length} file(s) set: ${after.files.join(", ")}${info.accept ? ` (input accepts ${info.accept})` : ""}.`;
}

async function objectForBackendNode(tabId, backendNodeId) {
  const { object } = await cdp(tabId, "DOM.resolveNode", { backendNodeId });
  if (!object?.objectId) throw new Error("The file input is gone. Click the upload button again.");
  return object.objectId;
}

async function fileUpload(args, ctx) {
  const tab = await ownedTab(args.tabId, ctx.session);
  const denied = await checkTab(tab, "site", ctx);
  if (denied) return fail(denied);
  const paths = args.paths;
  if (!Array.isArray(paths) || !paths.length) return fail('file_upload needs "paths".');
  // The MCP server marks key and credential files; only full access lets them through.
  const sensitive = Array.isArray(args.sensitivePaths) ? args.sensitivePaths : [];
  if (sensitive.length && !isFullAccess()) {
    return fail(`Refused to upload ${sensitive[0]}: it looks like a credential or key file. Ask the user to upload it themselves if they really want to.`);
  }
  await attach(tab.id);
  const st = attached.get(tab.id);
  const done = (how, msg) => ok(`Uploaded to ${how}: ${msg} The page now processes the file(s); check it with read_page or a screenshot.${dialogNotes(tab.id)}`);

  if (args.ref) {
    const markedInput = async (mode) => {
      const token = crypto.randomUUID();
      const r = await inPage(tab.id, (ref, t, m) => window.__t3BridgeReader.markFileInput(ref, t, m), [args.ref, token, mode]);
      if (!r || r.error) throw new Error(r?.error || `Element ${args.ref} not found.`);
      if (!r.marked) return null;
      const el = await evalElement(
        tab.id,
        `(() => { const deep = (root) => { const hit = root.querySelector('[data-t3-upload="${token}"]'); if (hit) return hit; for (const n of root.querySelectorAll("*")) { const h = n.shadowRoot && deep(n.shadowRoot); if (h) return h; } return null; }; const el = deep(document); el?.removeAttribute("data-t3-upload"); return el; })()`,
      );
      return el.objectId || null;
    };
    // 1. The file input itself, or its label.
    let objectId = await markedInput("direct");
    if (objectId) return done(`the file input at ${args.ref}`, await setFiles(tab.id, objectId, paths));
    // 2. An upload button or drop area: click it like the user would and
    //    answer the file chooser it opens (also inputs created on click).
    const point = await targetPoint(tab.id, { ref: args.ref });
    const chooser = await clickAndCatchChooser(tab.id, point);
    st.fileChooser = null;
    if (chooser?.backendNodeId) {
      return done(`the file chooser opened by ${args.ref}`, await setFiles(tab.id, await objectForBackendNode(tab.id, chooser.backendNodeId), paths));
    }
    // 3. No chooser: the only file input right next to the element.
    objectId = await markedInput("near");
    if (objectId) return done(`the file input next to ${args.ref}`, await setFiles(tab.id, objectId, paths));
    // 4. A drop area without any file input.
    const data = { items: [], files: paths, dragOperationsMask: 1 };
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await cdp(tab.id, "Input.dispatchDragEvent", { type, x: point.x, y: point.y, data });
    }
    return ok(`No file input or file chooser at ${args.ref}; dropped ${paths.length} file(s) onto it instead. Check with a screenshot whether the page accepted them.${dialogNotes(tab.id)}`);
  }

  // No ref: the chooser opened by the agent's last click...
  const ch = st.fileChooser;
  st.fileChooser = null;
  if (ch?.backendNodeId && Date.now() - ch.ts < CHOOSER_TTL_MS) {
    try {
      return done("the file chooser opened by your last click", await setFiles(tab.id, await objectForBackendNode(tab.id, ch.backendNodeId), paths));
    } catch (err) {
      if (/accepts one file/.test(err.message)) throw err;
      // Stale node: fall through to searching the page.
    }
  }
  // ...or the page's only file input.
  const res = await evalElement(tab.id, `(() => { const all = ${FIND_FILE_INPUTS}; return all.length === 1 ? all[0] : all.length; })()`);
  if (res.objectId) return done("the page's file input", await setFiles(tab.id, res.objectId, paths));
  const n = res.value ?? 0;
  return fail(
    n === 0
      ? "No file input on this page. Pass ref of the upload button or drop area (from read_page/find), or click it first and then call file_upload."
      : `The page has ${n} file inputs. Pass ref of the upload button or drop area you mean (from read_page/find).`,
  );
}

// ---------- navigation ----------
function normalizeUrl(url) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  return `https://${url}`;
}

// Resolves when the tab finishes loading. checkNow: the load may already be
// over (fast or cached pages), so look at the tab once the listener is set.
function waitForLoad(tabId, { timeoutMs = 30_000, checkNow = false } = {}) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") done();
    };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    if (checkNow) {
      chrome.tabs.get(tabId).then(
        (t) => t.status === "complete" && !t.pendingUrl && done(),
        () => done(),
      );
    }
  });
}

async function navigate(args, ctx) {
  const tab = await ownedTab(args.tabId, ctx.session);
  if (args.url === "back" || args.url === "forward") {
    const denied = await checkTab(tab, "site", ctx);
    if (denied) return fail(denied);
    const loaded = waitForLoad(tab.id);
    try {
      await (args.url === "back" ? chrome.tabs.goBack(tab.id) : chrome.tabs.goForward(tab.id));
    } catch {
      return fail(`There is no page to go ${args.url} to in this tab.`);
    }
    await loaded;
  } else {
    const url = normalizeUrl(String(args.url || ""));
    if (!/^https?:/i.test(url) && url !== "about:blank") return fail("Only http(s) URLs can be opened.");
    const denied = await checkPermission(url, "site", ctx);
    if (denied) return fail(denied);
    const loaded = waitForLoad(tab.id);
    await chrome.tabs.update(tab.id, { url });
    await loaded;
  }
  return afterLoad(tab.id, ctx, (now) => `Tab ${now.id}: ${now.title} - ${now.url}`);
}

// A redirect may land on a site that was not approved yet (or is blocked).
async function afterLoad(tabId, ctx, describe) {
  const now = await chrome.tabs.get(tabId);
  const denied = await checkTab(now, "site", ctx);
  if (denied) return fail(`The page ended on ${now.url || now.pendingUrl}. ${denied}`);
  return ok(describe(now));
}

// ---------- tools ----------
async function readTool(args, ctx, fn, fnArgs) {
  const tab = await ownedTab(args.tabId, ctx.session);
  const denied = await checkTab(tab, "site", ctx);
  if (denied) return fail(denied);
  if (!/^https?:/i.test(tab.url || "") && !isNeutralUrl(tab.url)) return fail("This page cannot be read by an extension.");
  return inPage(tab.id, fn, fnArgs);
}

const HANDLERS = {
  async tabs_context_mcp(args, ctx) {
    let tabs = await sessionTabs(ctx.session);
    if (!tabs.length && args.createIfEmpty) {
      await createTabInGroup(ctx.session);
      tabs = await sessionTabs(ctx.session);
    }
    const parts = [];
    if (!tabs.length) {
      parts.push("This session has no tabs yet. Call tabs_context_mcp with createIfEmpty: true or tabs_create_mcp, or request_user_tab to work in a tab the user already has open.");
    } else {
      parts.push(`${USE_GROUPS ? "Tabs in this session's group" : "Tabs in this session"} "${groupTitle(ctx.session)}":\n${describeTabs(tabs)}`);
    }
    if (isFullAccess()) {
      const mine = new Set(tabs.map((t) => t.id));
      // Blocked sites stay hidden even with full access.
      const others = (await chrome.tabs.query({})).filter((t) => !mine.has(t.id) && !tabIsBlocked(t));
      if (others.length) {
        parts.push(`Full access is on: you may also use these other open tabs. The user may be working in them, so do not navigate away, close them or submit anything unless asked.\n${describeTabs(others)}`);
      }
    }
    return ok(parts.join("\n\n"));
  },

  async tabs_create_mcp(args, ctx) {
    if (args.url) {
      const denied = await checkPermission(normalizeUrl(args.url), "site", ctx);
      if (denied) return fail(denied);
    }
    const tab = await createTabInGroup(ctx.session, args.url ? normalizeUrl(args.url) : undefined);
    if (!args.url) return ok(`Created tab ${tab.id}: about:blank`);
    await waitForLoad(tab.id, { checkNow: true });
    return afterLoad(tab.id, ctx, (t) => `Created tab ${t.id}: ${t.url || t.pendingUrl}`);
  },

  async request_user_tab(args, ctx) {
    const tabIds = await requestUserTabs(ctx, args.reason);
    if (tabIds === null) {
      return fail("The user did not share a tab. Do not attempt workarounds; ask the user how to proceed.");
    }
    // One at a time: the first tab may create the group the others join.
    const shared = [];
    const failed = [];
    for (const tabId of tabIds) {
      try {
        shared.push(await adoptTab(ctx.session, tabId));
      } catch (err) {
        failed.push(`- tab ${tabId}: ${String(err?.message || err)}`);
      }
    }
    const notShared = failed.length ? `\n\nThese tabs could not be shared:\n${failed.join("\n")}` : "";
    if (!shared.length) return fail(`The user picked tabs, but none could be shared.${notShared}`);
    if (shared.length === 1) {
      const [tab] = shared;
      return ok(`The user shared tab ${tab.id}: ${tab.title} - ${tab.url}\nIt is now in this session's group; use tabId ${tab.id}. The user is looking at this tab, so act carefully and do not navigate away unless asked.${notShared}`);
    }
    return ok(`The user shared ${shared.length} tabs:\n${shared.map((tab) => `- tabId ${tab.id}: ${tab.title} - ${tab.url}`).join("\n")}\nThey are now in this session's group. The user may be working in them, so act carefully and do not navigate away unless asked.${notShared}`);
  },

  async tabs_close_mcp(args, ctx) {
    const tab = await ownedTab(args.tabId, ctx.session);
    if (tabIsBlocked(tab)) return fail(`The user blocked ${hostOf(tab.url || tab.pendingUrl)} in T3 Browser Bridge.`);
    await chrome.tabs.remove(tab.id);
    return ok(`Closed tab ${tab.id}.`);
  },

  navigate,
  computer,
  file_upload: fileUpload,

  async read_page(args, ctx) {
    const r = await readTool(args, ctx, (o) => window.__t3BridgeReader.buildTree(o), [
      { filter: args.filter || "all", maxDepth: args.depth ?? 15, rootRef: args.ref_id, maxChars: args.max_chars ?? 50000, viewportOnly: !!args.viewport_only, reveal: isFullAccess() },
    ]);
    if (r?.isError) return r;
    if (!r || r.error) return fail(r?.error || "Could not read the page.");
    const v = r.viewport;
    return ok(
      `${r.title} - ${r.url}\nViewport ${v.width}x${v.height}, scrollY ${v.scrollY} of ${v.pageHeight}\n\n${r.tree || "(no matching elements)"}${r.truncated ? "\n\n[truncated: use ref_id, depth or filter: interactive]" : ""}${dialogNotes(args.tabId)}`,
    );
  },

  async find(args, ctx) {
    if (!args.query) return fail("find needs query.");
    const r = await readTool(args, ctx, (q, reveal) => window.__t3BridgeReader.find(q, 20, reveal), [args.query, isFullAccess()]);
    if (r?.isError) return r;
    return ok(r?.length ? r.join("\n") : `No elements match "${args.query}". Try read_page with filter: interactive.`);
  },

  async get_page_text(args, ctx) {
    const r = await readTool(args, ctx, (n) => window.__t3BridgeReader.pageText(n), [args.max_chars ?? 50000]);
    if (r?.isError) return r;
    return ok(`${r.title} - ${r.url}\n\n${r.text}${r.truncated ? "\n\n[truncated]" : ""}`);
  },

  async form_input(args, ctx) {
    const r = await readTool(args, ctx, (ref, v) => window.__t3BridgeReader.setValue(ref, v), [args.ref, args.value]);
    if (r?.isError) return r;
    if (!r || r.error) return fail(r?.error || "Could not set the value.");
    return ok(`Set ${args.ref}${r.state ? ` (${r.state})` : ""}.`);
  },

  async read_console_messages(args, ctx) {
    const tab = await ownedTab(args.tabId, ctx.session);
    const denied = await checkTab(tab, "site", ctx);
    if (denied) return fail(denied);
    const fresh = !attached.has(tab.id);
    await attach(tab.id);
    const st = attached.get(tab.id);
    let list = st.console;
    if (args.onlyErrors) list = list.filter((m) => m.level === "error" || m.level === "exception");
    if (args.pattern) {
      const re = new RegExp(args.pattern, "i");
      list = list.filter((m) => re.test(m.text));
    }
    list = list.slice(-(args.limit || 100));
    if (args.clear) st.console = [];
    const head = fresh ? "Started collecting console messages now; reload or repeat the action, then call again.\n" : "";
    return ok(head + (list.length ? list.map((m) => `[${m.level}] ${m.text}`).join("\n") : "No console messages."));
  },

  async read_network_requests(args, ctx) {
    const tab = await ownedTab(args.tabId, ctx.session);
    const denied = await checkTab(tab, "site", ctx);
    if (denied) return fail(denied);
    const fresh = !attached.has(tab.id);
    await attach(tab.id);
    const st = attached.get(tab.id);
    let list = [...st.network.values()];
    if (args.urlPattern) list = list.filter((r) => r.url.includes(args.urlPattern));
    list = list.slice(-(args.limit || 100));
    if (args.clear) st.network.clear();
    const head = fresh ? "Started collecting network requests now; reload or repeat the action, then call again.\n" : "";
    return ok(head + (list.length ? list.map((r) => `${r.method} ${r.status} ${r.type || ""} ${r.url.slice(0, 300)}`).join("\n") : "No requests."));
  },

  async resize_window(args, ctx) {
    const tab = await ownedTab(args.tabId, ctx.session);
    const w = Math.round(args.width);
    const h = Math.round(args.height);
    if (!(w >= 200 && h >= 200)) return fail("width and height must be at least 200.");
    await chrome.windows.update(tab.windowId, { width: w, height: h, state: "normal" });
    imageScale.delete(tab.id);
    return ok(`Window resized to ${w}x${h}.`);
  },

  async javascript_tool(args, ctx) {
    const tab = await ownedTab(args.tabId, ctx.session);
    const site = await checkTab(tab, "site", ctx);
    if (site) return fail(site);
    const denied = await checkTab(tab, "js", ctx);
    if (denied) return fail(denied);
    await attach(tab.id);
    const res = await cdp(tab.id, "Runtime.evaluate", {
      expression: String(args.text || ""),
      replMode: true,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      timeout: 30_000,
    });
    if (res.exceptionDetails) return fail(`Error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    let out;
    try {
      out = res.result.value === undefined ? String(res.result.description ?? res.result.type) : JSON.stringify(res.result.value, null, 2);
    } catch {
      out = String(res.result.description);
    }
    return ok((out || "undefined").slice(0, 20000));
  },

  async browser_batch(args, ctx) {
    const content = [];
    for (const [i, step] of (args.actions || []).entries()) {
      if (step.name === "browser_batch") return fail("browser_batch cannot be nested.");
      const res = await executeTool(step.name, step.input || {}, ctx);
      content.push({ type: "text", text: `#${i + 1} ${step.name}:` }, ...res.content);
      if (res.isError) return { isError: true, content };
    }
    return { content };
  },
};

export async function executeTool(name, args, ctx) {
  const handler = HANDLERS[name];
  if (!handler) return fail(`Unknown tool: ${name}`);
  if (settings.paused) {
    return fail("The user stopped browser control in this browser. Ask the user to resume it in the T3 Browser Bridge popup.");
  }
  const tabId = typeof args.tabId === "number" ? args.tabId : null;
  const tab = tabId !== null && name !== "browser_batch" ? await ownedTab(tabId, ctx.session).catch(() => null) : null;
  if (await noteCall(ctx, name, tab?.url)) await retitleGroup(ctx.session);
  ctx.label = sessionLabel(ctx.session);
  // No script goes into a blocked page, not even the indicator.
  const showsIndicator = !!tab && name !== "tabs_close_mcp" && !tabIsBlocked(tab);
  if (showsIndicator) await showIndicator(tabId, ctx.session);
  try {
    return await handler(args, ctx);
  } catch (err) {
    return fail(String(err?.message || err));
  } finally {
    if (showsIndicator) hideIndicator(tabId);
  }
}
