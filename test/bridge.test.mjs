// Integration test of the relay chain without Chrome:
//   MCP client (this test) -> mcp/server.mjs -> Unix socket -> host/native-host.mjs -> fake extension (this test)
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cleanup: wait until the child processes are gone before removing their
// directory, otherwise a host still writing its socket or log makes rmSync
// fail with ENOTEMPTY.
const exited = (p) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise((r) => p.once("exit", r)));
async function killAndWait(...procs) {
  const live = procs.filter(Boolean);
  for (const p of live) p.kill();
  await Promise.all(live.map(exited));
}
const removeDir = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

function startHost(env) {
  const host = spawn(process.execPath, [path.join(ROOT, "host/native-host.mjs")], { env, stdio: ["pipe", "pipe", "inherit"] });
  const received = [];
  let buf = Buffer.alloc(0);
  host.stdout.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      received.push(JSON.parse(buf.subarray(4, 4 + len).toString()));
      buf = buf.subarray(4 + len);
    }
  });
  const send = (msg) => {
    const body = Buffer.from(JSON.stringify(msg));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(body.length);
    host.stdin.write(Buffer.concat([h, body]));
  };
  return { host, received, send };
}

function startMcp(env) {
  const mcp = spawn(process.execPath, [path.join(ROOT, "mcp/server.mjs")], { env, stdio: ["pipe", "pipe", "inherit"] });
  const responses = new Map();
  let buf = "";
  mcp.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      responses.set(msg.id, msg);
    }
  });
  let nextId = 1;
  const call = async (method, params) => {
    const id = nextId++;
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (let i = 0; i < 200; i++) {
      if (responses.has(id)) return responses.get(id);
      await sleep(25);
    }
    throw new Error(`no response to ${method}`);
  };
  return { mcp, call };
}

test("MCP tool call is relayed to the extension and back", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-"));
  const env = { ...process.env, T3_CHROME_BRIDGE_DIR: path.join(dir, "b"), T3CODE_THREAD_ID: "thread-abc" };
  const { host, received, send } = startHost(env);
  const { mcp, call } = startMcp(env);
  try {
    send({ type: "hello", version: "0.1.0", browser: "Chrome/test" });
    await sleep(300);
    assert.equal(received[0]?.type, "hello_ack");
    assert.equal(fs.statSync(path.join(dir, "b")).mode & 0o777, 0o700);
    const sock = received[0].socket;
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);

    const init = await call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test-client" }, capabilities: {} });
    assert.equal(init.result.serverInfo.name, "t3-chrome");
    assert.match(init.result.instructions, /tabs_context_mcp/);

    const list = await call("tools/list", {});
    const names = list.result.tools.map((t) => t.name);
    for (const n of ["tabs_context_mcp", "navigate", "read_page", "find", "computer", "form_input", "file_upload", "javascript_tool", "browser_batch"]) {
      assert.ok(names.includes(n), `missing tool ${n}`);
    }

    const status = await call("tools/call", { name: "browser_status", arguments: {} });
    assert.match(status.result.content[0].text, /Connected to Chrome extension v0\.1\.0/);

    // The fake extension answers the tool request.
    const pending = call("tools/call", { name: "navigate", arguments: { url: "example.com", tabId: 7 } });
    let req;
    for (let i = 0; i < 100 && !req; i++) {
      req = received.find((m) => m.type === "tool_request");
      await sleep(20);
    }
    assert.ok(req, "extension got no tool_request");
    assert.equal(req.tool, "navigate");
    assert.deepEqual(req.args, { url: "example.com", tabId: 7 });
    assert.equal(req.session, "t3-thread-abc");
    assert.equal(req.client, "test-client");
    send({ type: "tool_response", id: req.id, result: { content: [{ type: "text", text: "Tab 7: Example" }] } });
    const res = await pending;
    assert.equal(res.result.content[0].text, "Tab 7: Example");

    // Extension disconnect: pending calls fail cleanly, socket is removed.
    const hanging = call("tools/call", { name: "read_page", arguments: { tabId: 7 } });
    await sleep(200);
    host.stdin.end();
    const failed = await hanging;
    assert.equal(failed.result.isError, true);
    await sleep(200);
    assert.equal(fs.existsSync(sock), false);
  } finally {
    await killAndWait(host, mcp);
    removeDir(dir);
  }
});

test("MCP server survives malformed messages and reports its version", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-"));
  const { mcp, call } = startMcp({ ...process.env, T3_CHROME_BRIDGE_DIR: path.join(dir, "b"), T3_CHROME_THREAD_TITLE: "0" });
  try {
    mcp.stdin.write('null\n5\n"text"\n[null]\n{broken\n');
    const init = await call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "t" }, capabilities: {} });
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    assert.deepEqual(init.result.serverInfo, { name: "t3-chrome", version: pkg.version });
    assert.equal(mcp.exitCode, null, "the server is still running");
    const unknown = await call("no/such/method", {});
    assert.equal(unknown.error.code, -32601);
  } finally {
    await killAndWait(mcp);
    removeDir(dir);
  }
});

test("MCP server reports a clear error when Chrome is not running", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-"));
  const env = { ...process.env, T3_CHROME_BRIDGE_DIR: path.join(dir, "none") };
  const { mcp, call } = startMcp(env);
  try {
    const res = await call("tools/call", { name: "tabs_context_mcp", arguments: {} });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /not connected/);
  } finally {
    await killAndWait(mcp);
    removeDir(dir);
  }
});

test("MCP server refuses a bridge directory with open permissions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-"));
  const bridge = path.join(dir, "b");
  fs.mkdirSync(bridge, { mode: 0o777 });
  fs.chmodSync(bridge, 0o777);
  fs.writeFileSync(path.join(bridge, "bridge-1.sock"), "");
  const { mcp, call } = startMcp({ ...process.env, T3_CHROME_BRIDGE_DIR: bridge });
  try {
    const res = await call("tools/call", { name: "tabs_context_mcp", arguments: {} });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /not connected/);
  } finally {
    await killAndWait(mcp);
    removeDir(dir);
  }
});

// Two browsers at once: each starts its own host. The session sticks to one.
async function waitFor(fn, what) {
  for (let i = 0; i < 150; i++) {
    const v = fn();
    if (v) return v;
    await sleep(20);
  }
  throw new Error(`timeout: ${what}`);
}

function fakeBrowser(env, name, browser) {
  const b = startHost(env);
  b.send({ type: "hello", version: "0.3.0", name, browser });
  // Answers every tool request with the browser's name.
  const answered = new Set();
  b.timer = setInterval(() => {
    for (const m of b.received) {
      if (m.type !== "tool_request" || answered.has(m.id)) continue;
      answered.add(m.id);
      b.send({ type: "tool_response", id: m.id, result: { content: [{ type: "text", text: `${name} answered ${m.tool}` }] } });
    }
  }, 10);
  b.stop = () => {
    clearInterval(b.timer);
    b.host.kill();
    return exited(b.host);
  };
  return b;
}

test("several browsers: default Chrome, list, switch, no silent fallback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-"));
  const env = { ...process.env, T3_CHROME_BRIDGE_DIR: path.join(dir, "b"), T3CODE_THREAD_ID: "thread-multi", T3_CHROME_THREAD_TITLE: "0" };
  // Opera's host starts last, so it has the newest socket (the old code picked it).
  const chrome = fakeBrowser(env, "Chrome", "Chrome/149.0.0.0");
  await waitFor(() => chrome.received.find((m) => m.type === "hello_ack"), "chrome hello_ack");
  await sleep(50);
  const opera = fakeBrowser(env, "Opera", "Chrome/159.0.0.0");
  await waitFor(() => opera.received.find((m) => m.type === "hello_ack"), "opera hello_ack");
  const { mcp, call } = startMcp(env);
  const textOf = (r) => r.result.content[0].text;
  try {
    await call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "t" }, capabilities: {} });
    const names = (await call("tools/list", {})).result.tools.map((t) => t.name);
    assert.ok(names.includes("list_browsers") && names.includes("switch_browser"));

    // Default: Chrome, even though Opera's host is newer.
    const ctx = await call("tools/call", { name: "tabs_context_mcp", arguments: {} });
    assert.match(textOf(ctx), /^Browser: Chrome\nChrome answered tabs_context_mcp/);
    const status = textOf(await call("tools/call", { name: "browser_status", arguments: {} }));
    assert.match(status, /Connected to Chrome extension v0\.3\.0/);
    assert.match(status, /Connected browsers: Chrome, Opera/);
    const list = textOf(await call("tools/call", { name: "list_browsers", arguments: {} }));
    assert.match(list, /- chrome: Chrome .*this session works here, default/);
    assert.match(list, /- opera: Opera /);

    // Switch on the user's request.
    const sw = await call("tools/call", { name: "switch_browser", arguments: { browser: "Opera" } });
    assert.match(textOf(sw), /now works in Opera/);
    assert.equal(textOf(await call("tools/call", { name: "read_page", arguments: { tabId: 1 } })), "Opera answered read_page");
    const bad = await call("tools/call", { name: "switch_browser", arguments: { browser: "firefox" } });
    assert.equal(bad.result.isError, true);
    assert.match(textOf(bad), /firefox is not connected\. Connected: Chrome, Opera/);

    // Opera closes: an error, not a silent move to Chrome.
    opera.stop();
    await sleep(300);
    const gone = await call("tools/call", { name: "read_page", arguments: { tabId: 1 } });
    assert.equal(gone.result.isError, true);
    assert.match(textOf(gone), /Opera is not connected, and this session works in Opera\. Connected: Chrome/);
    assert.equal(chrome.received.filter((m) => m.type === "tool_request" && m.tool === "read_page").length, 0);

    // Back to Chrome only when asked.
    await call("tools/call", { name: "switch_browser", arguments: { browser: "chrome" } });
    assert.equal(textOf(await call("tools/call", { name: "read_page", arguments: { tabId: 1 } })), "Chrome answered read_page");
  } finally {
    await Promise.all([chrome.stop(), opera.stop()]);
    await killAndWait(mcp);
    removeDir(dir);
  }
});

test("several browsers: the only connected browser is used, whatever it is", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-"));
  const env = { ...process.env, T3_CHROME_BRIDGE_DIR: path.join(dir, "b"), T3_CHROME_THREAD_TITLE: "0" };
  const opera = fakeBrowser(env, "Opera", "Chrome/159.0.0.0");
  await waitFor(() => opera.received.find((m) => m.type === "hello_ack"), "opera hello_ack");
  const { mcp, call } = startMcp(env);
  try {
    const ctx = await call("tools/call", { name: "tabs_context_mcp", arguments: {} });
    assert.match(ctx.result.content[0].text, /^Browser: Opera\nOpera answered/);
  } finally {
    await opera.stop();
    await killAndWait(mcp);
    removeDir(dir);
  }
});

test("several browsers: an extension reload (new host) keeps the session in the same browser", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-"));
  const env = { ...process.env, T3_CHROME_BRIDGE_DIR: path.join(dir, "b"), T3_CHROME_THREAD_TITLE: "0" };
  const chrome = fakeBrowser(env, "Chrome", "Chrome/149.0.0.0");
  const opera = fakeBrowser(env, "Opera", "Chrome/159.0.0.0");
  await waitFor(() => chrome.received.find((m) => m.type === "hello_ack") && opera.received.find((m) => m.type === "hello_ack"), "hello_ack");
  const { mcp, call } = startMcp(env);
  let opera2;
  try {
    await call("tools/call", { name: "switch_browser", arguments: { browser: "opera" } });
    opera.stop();
    opera2 = fakeBrowser(env, "Opera", "Chrome/159.0.0.0");
    await waitFor(() => opera2.received.find((m) => m.type === "hello_ack"), "opera2 hello_ack");
    await sleep(100);
    const r = await call("tools/call", { name: "find", arguments: { tabId: 1, query: "x" } });
    assert.equal(r.result.content[0].text, "Opera answered find");
  } finally {
    await Promise.all([chrome.stop(), opera.stop(), opera2?.stop()]);
    await killAndWait(mcp);
    removeDir(dir);
  }
});
