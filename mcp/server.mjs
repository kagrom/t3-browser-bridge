#!/usr/bin/env node
// MCP server (stdio, JSON-RPC 2.0, no dependencies). T3 Code starts one per
// agent session (Claude, Codex, OpenCode...). It forwards tool calls over a
// Unix socket to the native messaging host, which relays them to the browser
// extension (Chrome, Opera and other Chromium browsers).
import net from "node:net";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { listSockets, lineReader, logLine, BRIDGE_DIR, bridgeDirIsSafe } from "../host/common.mjs";
import { TOOLS, SERVER_INSTRUCTIONS } from "./tools.mjs";
import { prepareArgs } from "./files.mjs";

// The version comes from package.json, so it cannot drift from the extension's.
const SERVER_INFO = {
  name: "t3-chrome",
  version: JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
};
// One tab group per T3 thread when T3 tells us the thread id (Codex gets
// T3CODE_THREAD_ID from T3); otherwise one per MCP server process.
const SESSION = process.env.T3CODE_THREAD_ID
  ? `t3-${process.env.T3CODE_THREAD_ID}`
  : `mcp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
const TOOL_TIMEOUT_MS = Number(process.env.T3_CHROME_TIMEOUT_MS || 150_000);
let clientName = "unknown";

// ---------- session name: the T3 thread title ----------
// The extension shows it on the tab group, the page indicator and in the
// popup. Read through the local T3 CLI (no network); refreshed in the
// background because the user or T3 may rename the thread. 0 = check before
// every call (tests).
const THREAD_ID = process.env.T3CODE_THREAD_ID || "";
const T3_CLI = process.env.T3CODE_CLI_PATH || path.join(os.homedir(), ".t3", "bin", "t3");
const TITLE_REFRESH_MS = Number(process.env.T3_CHROME_TITLE_REFRESH_MS ?? 60_000);
const thread = { title: "", fetchedAt: 0 };
let titleFetch = null;

function refreshThreadTitle() {
  if (!THREAD_ID || process.env.T3_CHROME_THREAD_TITLE === "0") return Promise.resolve();
  if (titleFetch) return titleFetch;
  titleFetch = new Promise((resolve) => {
    execFile(T3_CLI, ["thread", "show", THREAD_ID, "--json", "--messages", "0"], { timeout: 5000, maxBuffer: 1 << 20 }, (err, stdout) => {
      thread.fetchedAt = Date.now();
      if (!err) {
        try {
          const title = JSON.parse(stdout)?.thread?.title;
          if (typeof title === "string") thread.title = title.replace(/\s+/g, " ").trim().slice(0, 80);
        } catch {}
      }
      titleFetch = null;
      resolve();
    });
  });
  return titleFetch;
}

async function sessionName() {
  const stale = Date.now() - thread.fetchedAt >= TITLE_REFRESH_MS;
  // First call (or tests): wait briefly; later refreshes never delay a tool call.
  if (thread.fetchedAt === 0 || TITLE_REFRESH_MS === 0) await Promise.race([refreshThreadTitle(), new Promise((r) => setTimeout(r, 3000))]);
  else if (stale) refreshThreadTitle();
  return thread.title;
}
refreshThreadTitle();

// ---------- browsers ----------
// Every running browser with the extension (Chrome, Opera, another profile...)
// starts its own native host, and every host listens on its own socket. The
// session works in one browser: the only one connected, else the default
// (Chrome unless config.json says otherwise), until switch_browser. It never
// moves to another browser on its own: tab ids differ between browsers.
function readConfig() {
  if (!bridgeDirIsSafe()) return {};
  const file = path.join(BRIDGE_DIR, "config.json");
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch (err) {
    // A typo in config.json must not go unnoticed: the defaults apply instead.
    logLine(`ignoring ${file}: ${err.message}`);
    return {};
  }
}
const DEFAULT_BROWSER = String(process.env.T3_CHROME_DEFAULT_BROWSER || readConfig().defaultBrowser || "chrome").toLowerCase();

let conn = null; // { sock, pending, path, key, name, ext, hostPid }
let bound = null; // { key, name } of the browser this session works in
let connecting = null;
let nextId = 1;

const NOT_CONNECTED =
  'The T3 Browser Bridge extension is not connected. Open Google Chrome (or Opera) with the "T3 Browser Bridge" extension enabled, then retry.';

// Older extensions send only "Chrome/x.y" (Opera's UA has " OPR/").
function browserName(ext) {
  if (!ext) return "Browser";
  return ext.name || (/OPR\//.test(ext.browser || "") ? "Opera" : "Chrome");
}

function openSocket(sockPath) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    const onConnectError = (err) => {
      // Only a refused connection means a stale socket left by a crashed host;
      // other errors must not delete a live host's socket.
      if (err.code === "ECONNREFUSED") {
        try {
          fs.unlinkSync(sockPath);
        } catch {}
      }
      reject(err);
    };
    sock.once("error", onConnectError);
    sock.once("connect", () => {
      sock.off("error", onConnectError);
      const c = { sock, pending: new Map(), path: sockPath, name: "Browser" };
      sock.on(
        "data",
        lineReader((msg) => {
          if (msg.type === "event") return;
          const p = c.pending.get(msg.id);
          if (!p) return;
          c.pending.delete(msg.id);
          clearTimeout(p.timer);
          p.resolve(msg);
        }),
      );
      const fail = () => {
        for (const p of c.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error(`Connection to ${c.name} was lost.`));
        }
        c.pending.clear();
        if (conn === c) conn = null;
      };
      sock.on("close", fail);
      sock.on("error", fail);
      resolve(c);
    });
  });
}

function requestOn(c, payload, timeoutMs = TOOL_TIMEOUT_MS) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      c.pending.delete(id);
      reject(new Error(`${c.name} did not answer within ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);
    c.pending.set(id, { resolve, reject, timer });
    c.sock.write(JSON.stringify({ ...payload, id }) + "\n");
  });
}

// All connected browsers, oldest host first. Keys: "chrome", "opera",
// "chrome-2" for a second Chrome profile. Callers close what they do not keep.
async function discover() {
  const found = [];
  for (const sockPath of listSockets().reverse()) {
    let c = conn && conn.path === sockPath && !conn.sock.destroyed ? conn : null;
    try {
      if (!c) c = await openSocket(sockPath);
      const st = await requestOn(c, { type: "status" }, 3000);
      c.ext = st.extension;
      c.hostPid = st.hostPid;
      c.clients = st.clients;
      c.name = browserName(st.extension);
      found.push(c);
    } catch {
      if (c && c !== conn) c.sock.destroy();
    }
  }
  const seen = new Map();
  for (const c of found) {
    const base = c.name.toLowerCase().replace(/\s+/g, "-");
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    c.key = n === 1 ? base : `${base}-${n}`;
  }
  return found;
}

function closeUnused(list) {
  for (const c of list) if (c !== conn) c.sock.destroy();
}

function describeBrowsers(list) {
  return list.map((c) => c.name + (c.key !== c.name.toLowerCase() ? ` [${c.key}]` : "")).join(", ");
}

function connect() {
  if (conn && !conn.sock.destroyed) return Promise.resolve(conn);
  connecting ||= (async () => {
    const all = await discover();
    try {
      if (!all.length) throw new Error(NOT_CONNECTED);
      let pick;
      if (bound) {
        pick = all.find((c) => c.key === bound.key);
        if (!pick) {
          throw new Error(
            `${bound.name} is not connected, and this session works in ${bound.name}. Connected: ${describeBrowsers(all)}. Ask the user whether to continue in another browser; if so, call switch_browser.`,
          );
        }
      } else if (all.length === 1) {
        pick = all[0];
      } else {
        pick = all.find((c) => c.key === DEFAULT_BROWSER);
        if (!pick) {
          throw new Error(`Several browsers are connected (${describeBrowsers(all)}) and none is the default (${DEFAULT_BROWSER}). Ask the user which one to use, then call switch_browser.`);
        }
      }
      conn = pick;
      bound = { key: pick.key, name: pick.name };
      return pick;
    } finally {
      closeUnused(all);
    }
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function request(payload, timeoutMs = TOOL_TIMEOUT_MS) {
  return requestOn(await connect(), payload, timeoutMs);
}

async function browserStatus() {
  const all = await discover();
  try {
    if (!all.length) return text(NOT_CONNECTED, true);
    let c;
    try {
      c = await connect();
    } catch (err) {
      return text(err.message, true);
    }
    const st = all.find((x) => x === c) || c;
    const ext = st.ext;
    const lines = [
      ext
        ? `Connected to ${c.name} extension v${ext.version} (${ext.browser || c.name}). Host pid ${st.hostPid}, ${st.clients} MCP client(s).`
        : "Native host is running but the extension has not said hello yet. Reload the extension.",
    ];
    if (all.length > 1) lines.push(`Connected browsers: ${describeBrowsers(all)}. This session works in ${c.name}; switch_browser changes it.`);
    return text(lines.join("\n"), !ext);
  } finally {
    closeUnused(all);
  }
}

async function listBrowsers() {
  const all = await discover();
  try {
    if (!all.length) return text(NOT_CONNECTED, true);
    const rows = all.map((c) => {
      const notes = [];
      if (bound?.key === c.key) notes.push("this session works here");
      if (c.key === DEFAULT_BROWSER) notes.push("default");
      return `- ${c.key}: ${c.name} (${c.ext?.browser || "?"}), extension v${c.ext?.version || "?"}${notes.length ? ` - ${notes.join(", ")}` : ""}`;
    });
    return text(`Connected browsers:\n${rows.join("\n")}`);
  } finally {
    closeUnused(all);
  }
}

async function switchBrowser(args) {
  const want = String(args?.browser || "").trim().toLowerCase().replace(/\s+/g, "-");
  if (!want) return text("browser is required, e.g. \"opera\" or \"chrome\". Call list_browsers to see the connected ones.", true);
  const all = await discover();
  try {
    if (!all.length) return text(NOT_CONNECTED, true);
    const pick = all.find((c) => c.key === want) || all.find((c) => c.key.startsWith(want));
    if (!pick) return text(`${args.browser} is not connected. Connected: ${describeBrowsers(all)}.`, true);
    if (conn && conn !== pick) conn.sock.destroy();
    conn = pick;
    const same = bound?.key === pick.key;
    bound = { key: pick.key, name: pick.name };
    return text(
      same
        ? `This session already works in ${pick.name}.`
        : `This session now works in ${pick.name}. Tab ids from another browser do not apply here: call tabs_context_mcp.`,
    );
  } finally {
    closeUnused(all);
  }
}

const LOCAL_TOOLS = { browser_status: browserStatus, list_browsers: listBrowsers, switch_browser: switchBrowser };

async function callTool(name, args) {
  if (LOCAL_TOOLS[name]) {
    try {
      return await LOCAL_TOOLS[name](args);
    } catch (err) {
      return text(err.message, true);
    }
  }
  if (!TOOLS.some((t) => t.name === name)) return text(`Unknown tool: ${name}`, true);
  try {
    args = prepareArgs(name, args || {});
  } catch (err) {
    return text(err.message, true);
  }
  try {
    const res = await request({
      type: "tool_request",
      tool: name,
      args,
      session: SESSION,
      sessionName: await sessionName(),
      client: clientName,
    });
    const result = res.result || text("Empty response from extension.", true);
    // The agent always sees which browser it works in.
    if (name === "tabs_context_mcp" && bound && result.content?.[0]?.type === "text") {
      result.content[0] = { ...result.content[0], text: `Browser: ${bound.name}\n${result.content[0].text}` };
    }
    return result;
  } catch (err) {
    return text(err.message, true);
  }
}

function text(t, isError = false) {
  return { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) };
}

// ---------- MCP stdio JSON-RPC ----------
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  try {
    switch (method) {
      case "initialize":
        clientName = params?.clientInfo?.name || clientName;
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS,
          },
        });
      case "ping":
        return send({ jsonrpc: "2.0", id, result: {} });
      case "tools/list":
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({
              name,
              description,
              inputSchema,
              ...(annotations ? { annotations } : {}),
            })),
          },
        });
      case "tools/call": {
        const result = await callTool(params?.name, params?.arguments);
        return send({ jsonrpc: "2.0", id, result });
      }
      case "resources/list":
        return send({ jsonrpc: "2.0", id, result: { resources: [] } });
      case "prompts/list":
        return send({ jsonrpc: "2.0", id, result: { prompts: [] } });
      default:
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: err.message } });
  }
}

process.stdin.on(
  "data",
  lineReader((msg) => {
    if (Array.isArray(msg)) msg.forEach(handle);
    else handle(msg);
  }),
);
process.stdin.on("end", () => process.exit(0));
