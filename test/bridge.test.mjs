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
    host.kill();
    mcp.kill();
    fs.rmSync(dir, { recursive: true, force: true });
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
    mcp.kill();
    fs.rmSync(dir, { recursive: true, force: true });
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
    mcp.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
