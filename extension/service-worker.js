// T3 Browser Bridge - service worker.
// Native host <-> tool router. Every agent session (one T3 thread) gets its
// own tab group and may only touch tabs in that group. Sites need user
// approval (once per session or always). No network access of its own.
import { executeTool, onTabRemoved, detachAll, onDebuggerEvent, onDebuggerDetach } from "./tools.js";
import { settings, loadSettings } from "./settings.js";
import { BROWSER_NAME, BROWSER_VERSION } from "./browser.js";

const HOST_NAME = "com.t3code.chrome_bridge";
let port = null;
let connected = false;
let lastError = "";

// ---------- native messaging ----------
function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (err) {
    lastError = String(err?.message || err);
    port = null;
    return;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    lastError = chrome.runtime.lastError?.message || "disconnected";
    console.warn("native host disconnected:", lastError);
    port = null;
    connected = false;
    updateBadge();
    scheduleRetry();
  });
  port.postMessage({ type: "hello", version: chrome.runtime.getManifest().version, name: BROWSER_NAME, browser: BROWSER_VERSION });
}

function post(msg) {
  try {
    port?.postMessage(msg);
  } catch (err) {
    console.warn("postMessage failed", err);
  }
}

async function onHostMessage(msg) {
  if (msg.type === "hello_ack") {
    connected = true;
    lastError = "";
    retryDelay = 1000;
    updateBadge();
    return;
  }
  if (msg.type === "pong") return;
  if (msg.type !== "tool_request") return;
  await loadSettings();
  let result;
  try {
    result = await executeTool(msg.tool, msg.args || {}, { session: msg.session, client: msg.client, sessionName: msg.sessionName || "" });
  } catch (err) {
    result = { isError: true, content: [{ type: "text", text: String(err?.message || err) }] };
  }
  post({ type: "tool_response", id: msg.id, result });
}

function updateBadge() {
  const paused = settings.paused;
  const full = settings.mode === "full";
  chrome.action.setBadgeText({ text: paused ? "II" : !connected ? "!" : full ? "ALL" : "" });
  chrome.action.setBadgeBackgroundColor({ color: paused ? "#b26b00" : "#c62828" });
}

// Fast retry with backoff (1 s -> 30 s) after a failed or dropped connection.
let retryDelay = 1000;
let retryTimer = null;
function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30_000);
}

// Reconnect loop: Chrome keeps the worker alive while the native port is
// open; the alarm restarts the connection after a host crash or restart.
chrome.alarms.create("t3-bridge-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "t3-bridge-reconnect") return;
  if (!port) connect();
  else post({ type: "ping" });
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

// ---------- UI messages (popup, approval window, page indicator) ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "get_status") {
    sendResponse({ connected, lastError, version: chrome.runtime.getManifest().version });
    return;
  }
  if (msg?.type === "user_stop") {
    stopAgents();
    return;
  }
  if (msg?.type === "settings_changed") {
    loadSettings().then(updateBadge);
    return;
  }
  if (msg?.type === "reconnect") {
    if (!port) connect();
    sendResponse({ ok: true });
    return;
  }
});

// "Stop": pause all agents until the user resumes in the popup.
async function stopAgents() {
  await loadSettings();
  settings.paused = true;
  await chrome.storage.local.set({ paused: true });
  await detachAll();
  post({ type: "event", event: "paused_by_user" });
  updateBadge();
}

chrome.commands.onCommand.addListener((cmd) => {
  if (cmd === "stop-agent") stopAgents();
});

// The badge shows "ALL" while full access is on (settings.js updates settings first).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && ("mode" in changes || "paused" in changes)) updateBadge();
});

chrome.tabs.onRemoved.addListener(onTabRemoved);
chrome.debugger.onEvent.addListener(onDebuggerEvent);
chrome.debugger.onDetach.addListener(onDebuggerDetach);

loadSettings().then(() => {
  updateBadge();
  connect();
});
