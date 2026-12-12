#!/usr/bin/env node
// MCP server (stdio, JSON-RPC 2.0, no dependencies). T3 Code starts one per
// agent session (Claude, Codex, OpenCode...). It forwards tool calls over a
// Unix socket to the native messaging host, which relays them to the Chrome
// extension.
import net from "node:net";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { listSockets, lineReader } from "../host/common.mjs";
import { TOOLS, SERVER_INSTRUCTIONS } from "./tools.mjs";
import { prepareArgs } from "./files.mjs";

const SERVER_INFO = { name: "t3-chrome", version: "0.2.0" };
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

// ---------- connection to the native host ----------
let conn = null; // { sock, pending: Map }
let nextId = 1;

function connect() {
  if (conn && !conn.sock.destroyed) return Promise.resolve(conn);
  const candidates = listSockets();
  if (candidates.length === 0) {
    return Promise.reject(
      new Error(
        "Chrome extension is not connected. Open Google Chrome with the \"T3 Chrome Bridge\" extension enabled (chrome://extensions), then retry.",
      ),
    );
  }
  return tryConnect(candidates);
}

function tryConnect(paths) {
  const [first, ...rest] = paths;
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(first);
    sock.once("connect", () => {
      const c = { sock, pending: new Map() };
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
          p.reject(new Error("Connection to Chrome was lost."));
        }
        c.pending.clear();
        if (conn === c) conn = null;
      };
      sock.on("close", fail);
      sock.on("error", fail);
      conn = c;
      resolve(c);
    });
    sock.once("error", () => {
      // Stale socket left by a crashed host: remove it and try the next one.
      try {
        fs.unlinkSync(first);
      } catch {}
      if (rest.length) tryConnect(rest).then(resolve, reject);
      else
        reject(
          new Error(
            "Chrome extension is not connected. Open Google Chrome with the \"T3 Chrome Bridge\" extension enabled, then retry.",
          ),
        );
    });
  });
}

async function request(payload, timeoutMs = TOOL_TIMEOUT_MS) {
  const c = await connect();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      c.pending.delete(id);
      reject(new Error(`Chrome did not answer within ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);
    c.pending.set(id, { resolve, reject, timer });
    c.sock.write(JSON.stringify({ ...payload, id }) + "\n");
  });
}

async function callTool(name, args) {
  if (name === "browser_status") {
    try {
      const st = await request({ type: "status" }, 5000);
      const ext = st.extension;
      return text(
        ext
          ? `Connected to Chrome extension v${ext.version} (${ext.browser || "Chrome"}). Host pid ${st.hostPid}, ${st.clients} MCP client(s).`
          : "Native host is running but the extension has not said hello yet. Reload the extension.",
        !ext,
      );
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
    return res.result || text("Empty response from extension.", true);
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
