#!/usr/bin/env node
// End-to-end test in a real browser (Chrome for Testing from Playwright's
// cache), with a temporary profile. Does not touch the user's Chrome.
//
//   node test/e2e.mjs [path/to/chrome-binary]
//   node test/e2e.mjs /Applications/Opera.app/Contents/MacOS/Opera
//
// Chain under test: MCP JSON-RPC -> mcp/server.mjs -> socket -> native host
// (started by Chrome) -> extension service worker -> CDP / content script.
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A failed step can leave a tool call pending; its later timeout must not crash the run.
process.on("unhandledRejection", () => {});

function findChrome() {
  if (process.argv[2]) return process.argv[2];
  const base = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const dirs = fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
  for (const d of dirs) {
    const p = path.join(base, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (fs.existsSync(p)) return p;
  }
  throw new Error("No Chrome for Testing found; pass a binary path.");
}

// ---------- test page ----------
const PAGE = `<!doctype html><html><head><title>Bridge test page</title></head><body>
<main>
  <h1>Order form</h1>
  <label for="name">Full name</label><input id="name" placeholder="Your name">
  <label for="pw">Password</label><input id="pw" type="password" value="hunter2">
  <label for="city">City</label><input id="city">
  <label for="size">Size</label><select id="size"><option>Small</option><option>Large</option></select>
  <label><input type="checkbox" id="gift"> Gift wrap</label>
  <button id="submit" onclick="submitForm()">Submit order</button>
  <p id="out">Not submitted</p>
  <a href="/second">Second page</a>
</main>
<script>
  function submitForm() {
    const $ = (id) => document.getElementById(id);
    const v = [$("name").value, $("city").value, $("size").value, $("gift").checked].join("|");
    document.getElementById("out").textContent = "Submitted: " + v;
    console.log("submitted", v);
  }
</script></body></html>`;

// Upload patterns seen on real sites: a plain input, a hidden input behind a
// styled button (TikTok Studio), an input created on click, a drop-only area.
const UPLOAD_PAGE = `<!doctype html><html><head><title>Upload test</title></head><body>
<main>
  <label for="doc">Attachment</label><input id="doc" type="file" multiple>
  <div class="uploader">
    <input id="video" type="file" accept="video/*" style="display:none">
    <button id="pick" onclick="document.getElementById('video').click()">Select video</button>
  </div>
  <button id="dyn">Add photo</button>
  <div id="drop" role="button" tabindex="0" aria-label="Drop area" style="width:300px;height:120px;border:2px dashed #888">Drop files here</div>
  <p id="log">-</p>
</main>
<script>
  const log = (k, files) => { document.getElementById("log").textContent += " " + k + ":" + [...files].map((f) => f.name + "/" + f.size).join(","); };
  document.getElementById("doc").addEventListener("change", (e) => log("doc", e.target.files));
  document.getElementById("video").addEventListener("change", (e) => log("video", e.target.files));
  document.getElementById("dyn").addEventListener("click", () => {
    const i = document.createElement("input");
    i.type = "file";
    i.addEventListener("change", () => log("photo", i.files));
    i.click();
  });
  const drop = document.getElementById("drop");
  drop.addEventListener("dragover", (e) => e.preventDefault());
  drop.addEventListener("drop", (e) => { e.preventDefault(); log("drop", e.dataTransfer.files); });
</script></body></html>`;

const server = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(req.url === "/second" ? "<title>Second</title><h1>Second page</h1>" : req.url === "/upload" ? UPLOAD_PAGE : PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const pageUrl = `http://127.0.0.1:${server.address().port}/`;

// Opera ignores --load-extension and has no working tab groups: the extension
// is loaded over the DevTools pipe and keeps each session's tabs on a list.
// Opera reads native host manifests only from Chrome's folder, so the test
// uses its own host name there (removed afterwards) and never touches the
// real com.t3code.chrome_bridge manifest.
const browserBin = findChrome();
const OPERA = /Opera/.test(browserBin);
const GROUP = OPERA ? "session" : "group"; // tabs_context_mcp: Tabs in this session's group "..." / Tabs in this session "..."
const HOST_NAME = OPERA ? "com.t3code.chrome_bridge_e2e" : "com.t3code.chrome_bridge";

// ---------- temp profile, extension copy with a fixed key, native host ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-e2e-"));
const udd = path.join(tmp, "profile");
const extDir = path.join(tmp, "extension");
const bridgeDir = path.join(tmp, "bridge");
// Stand-in for the T3 CLI: prints the thread title once the test writes it.
const titleFile = path.join(tmp, "thread.json");
const fakeT3 = path.join(tmp, "fake-t3");
fs.writeFileSync(fakeT3, `#!/bin/sh\n[ -f "${titleFile}" ] && cat "${titleFile}" || exit 1\n`, { mode: 0o755 });
fs.cpSync(path.join(ROOT, "extension"), extDir, { recursive: true });

const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const der = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });
const extId = [...crypto.createHash("sha256").update(der).digest("hex").slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
  .join("");
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));
manifest.key = der.toString("base64");
fs.writeFileSync(path.join(extDir, "manifest.json"), JSON.stringify(manifest));
if (OPERA) {
  const sw = path.join(extDir, "service-worker.js");
  const src = fs.readFileSync(sw, "utf8");
  assert.ok(src.includes('const HOST_NAME = "com.t3code.chrome_bridge";'));
  fs.writeFileSync(sw, src.replace('const HOST_NAME = "com.t3code.chrome_bridge";', `const HOST_NAME = "${HOST_NAME}";`));
}

const launcher = path.join(tmp, "launch-host.sh");
fs.writeFileSync(
  launcher,
  `#!/bin/sh\nexport T3_CHROME_BRIDGE_DIR="${bridgeDir}"\nexec "${process.execPath}" "${path.join(ROOT, "host/native-host.mjs")}" "$@"\n`,
  { mode: 0o755 },
);
const nmDir = OPERA ? path.join(os.homedir(), "Library/Application Support/Google/Chrome/NativeMessagingHosts") : path.join(udd, "NativeMessagingHosts");
const nmFile = path.join(nmDir, `${HOST_NAME}.json`);
fs.mkdirSync(nmDir, { recursive: true });
fs.writeFileSync(
  nmFile,
  JSON.stringify({ name: HOST_NAME, description: "test", path: launcher, type: "stdio", allowed_origins: [`chrome-extension://${extId}/`] }),
);
if (OPERA) process.on("exit", () => fs.rmSync(nmFile, { force: true }));

const chrome = spawn(
  browserBin,
  [
    `--user-data-dir=${udd}`,
    ...(OPERA ? ["--remote-debugging-pipe", "--enable-unsafe-extension-debugging"] : [`--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`]),
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    "--window-size=1200,900",
    "about:blank",
  ],
  { stdio: OPERA ? ["ignore", "ignore", "pipe", "pipe", "pipe"] : ["ignore", "ignore", "pipe"] },
);
if (OPERA) {
  await sleep(2000);
  const loaded = await new Promise((resolve) => {
    let buf = "";
    chrome.stdio[4].on("data", (c) => {
      buf += c;
      const i = buf.indexOf("\0");
      if (i >= 0) resolve(JSON.parse(buf.slice(0, i)));
    });
    chrome.stdio[3].write(JSON.stringify({ id: 1, method: "Extensions.loadUnpacked", params: { path: extDir } }) + "\0");
    setTimeout(() => resolve(null), 10_000);
  });
  if (loaded?.result?.id !== extId) throw new Error(`Opera did not load the extension: ${JSON.stringify(loaded)}`);
}
let devtoolsPort;
chrome.stderr.on("data", (d) => {
  const m = String(d).match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
  if (m) devtoolsPort = Number(m[1]);
});

// ---------- MCP client ----------
const mcp = spawn(process.execPath, [path.join(ROOT, "mcp/server.mjs")], {
  env: { ...process.env, T3_CHROME_BRIDGE_DIR: bridgeDir, T3CODE_THREAD_ID: "e2e-thread", T3CODE_CLI_PATH: fakeT3, T3_CHROME_TITLE_REFRESH_MS: "0" },
  stdio: ["pipe", "pipe", "inherit"],
});
const responses = new Map();
let mbuf = "";
mcp.stdout.on("data", (c) => {
  mbuf += c;
  let i;
  while ((i = mbuf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(mbuf.slice(0, i));
    mbuf = mbuf.slice(i + 1);
    responses.set(msg.id, msg);
  }
});
let rid = 1;
async function rpc(method, params, timeoutMs = 60_000) {
  const id = rid++;
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (responses.has(id)) return responses.get(id);
    await sleep(30);
  }
  throw new Error(`timeout: ${method}`);
}
async function tool(name, args = {}) {
  const r = await rpc("tools/call", { name, arguments: args });
  return r.result;
}
const textOf = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

// Approve the site in the approval popup through DevTools (simulates the user's click).
async function approvePopup(button = "once") {
  for (let i = 0; i < 100; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    const t = targets.find((x) => x.url.includes("/approve.html"));
    if (t) {
      // Wait until approve.js has run (buttons get their labels), then click.
      const expression = `new Promise((resolve) => {
        const go = () => { const b = document.getElementById(${JSON.stringify(button)}); if (b && b.textContent) { b.click(); resolve(true); } else setTimeout(go, 50); };
        go();
      })`;
      await evalIn((x) => x.id === t.id, expression);
      return t.url;
    }
    await sleep(100);
  }
  throw new Error("approval popup did not appear");
}

// Change the extension's settings like the popup does (chrome.storage.local in the service worker).
async function setExtensionSettings(values) {
  const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
  const sw = targets.find((x) => x.type === "service_worker" && x.url.startsWith(`chrome-extension://${extId}/`));
  if (!sw) throw new Error("extension service worker target not found");
  const ws = new WebSocket(sw.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  const done = new Promise((r) => ws.addEventListener("message", (e) => JSON.parse(e.data).id === 1 && r(JSON.parse(e.data))));
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: `chrome.storage.local.set(${JSON.stringify(values)}).then(() => true)`, awaitPromise: true } }));
  const res = await Promise.race([done, sleep(5000).then(() => null)]);
  ws.close();
  if (!res?.result?.result?.value) throw new Error(`could not change settings: ${JSON.stringify(res)}`);
  await sleep(100); // storage.onChanged reaches settings.js
}

// Evaluate an expression in an extension page or the service worker.
async function evalIn(match, expression) {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    target = targets.find(match);
    if (!target) await sleep(100);
  }
  if (!target) throw new Error("target not found");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  let n = 0;
  const run = (expr, ms) => {
    const id = ++n;
    const done = new Promise((r) => ws.addEventListener("message", (e) => JSON.parse(e.data).id === id && r(JSON.parse(e.data))));
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    return Promise.race([done, sleep(ms).then(() => null)]);
  };
  // Extension pages: wait until the page has loaded (Opera opens popup windows
  // slowly; an early call runs in the initial empty document and is lost).
  if (target.type === "page") {
    for (let i = 0; i < 50; i++) {
      const r = await run(`document.readyState === "complete" && typeof chrome === "object" && !!chrome.runtime`, 1000);
      if (r?.result?.result?.value === true) break;
      await sleep(100);
    }
  }
  const res = await run(expression, 10_000);
  ws.close();
  if (res?.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || "evaluation failed");
  return res?.result?.result?.value;
}
const inWorker = (expression) => evalIn((x) => x.type === "service_worker" && x.url.startsWith(`chrome-extension://${extId}/`), expression);
const inPopup = (expression) => evalIn((x) => x.url === `chrome-extension://${extId}/popup.html`, expression);

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(`PASS ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.message}`);
  }
}

try {
  await rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "e2e" }, capabilities: {} });

  let connected = false;
  for (let i = 0; i < 60 && !connected; i++) {
    const r = await tool("browser_status");
    connected = !r.isError;
    if (!connected) await sleep(500);
  }
  await step("extension connects through the native host", async () => assert.ok(connected, "no connection after 30 s"));
  if (!connected) throw new Error("stop: not connected");

  let tabId;
  await step("tabs_context_mcp creates a tab group", async () => {
    const r = await tool("tabs_context_mcp", { createIfEmpty: true });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), new RegExp(`^Browser: ${OPERA ? "Opera" : "\\w+"}\n`));
    tabId = Number(textOf(r).match(/tabId (\d+)/)[1]);
    assert.match(textOf(r), /T3 e2e-th/);
  });

  await step("navigate asks for approval, then loads the page", async () => {
    const pending = tool("navigate", { url: pageUrl, tabId });
    const popupUrl = await approvePopup("once");
    assert.match(popupUrl, /host=127\.0\.0\.1/);
    const r = await pending;
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /Bridge test page/);
  });

  let tree = "";
  await step("read_page returns refs and redacts the password", async () => {
    const r = await tool("read_page", { tabId });
    tree = textOf(r);
    assert.ok(!r.isError, tree);
    assert.match(tree, /textbox "Full name" \[ref_\d+\]/);
    assert.match(tree, /button "Submit order" \[ref_\d+\]/);
    assert.match(tree, /\[value redacted\]/);
    assert.ok(!tree.includes("hunter2"), "password leaked");
  });
  const ref = (re) => tree.match(re)?.[1];

  await step("find locates the button", async () => {
    const r = await tool("find", { tabId, query: "submit button" });
    assert.match(textOf(r), /Submit order/);
  });

  await step("form_input fills text, select and checkbox", async () => {
    for (const [re, value] of [
      [/textbox "Full name" \[(ref_\d+)\]/, "Ada Lovelace"],
      [/combobox "Size" \[(ref_\d+)\]/, "Large"],
      [/checkbox "Gift wrap" \[(ref_\d+)\]/, true],
    ]) {
      const r = await tool("form_input", { tabId, ref: ref(re), value });
      assert.ok(!r.isError, textOf(r));
    }
  });

  await step("computer type into a field (CDP insertText)", async () => {
    const r = await tool("computer", { tabId, action: "type", ref: ref(/textbox "City" \[(ref_\d+)\]/), text: "Gdańsk" });
    assert.ok(!r.isError, textOf(r));
  });

  await step("computer left_click on ref submits the form", async () => {
    const c = await tool("read_console_messages", { tabId }); // start collecting
    assert.ok(!c.isError, textOf(c));
    const r = await tool("computer", { tabId, action: "left_click", ref: ref(/button "Submit order" \[(ref_\d+)\]/) });
    assert.ok(!r.isError, textOf(r));
    const t = await tool("get_page_text", { tabId });
    assert.match(textOf(t), /Submitted: Ada Lovelace\|Gdańsk\|Large\|true/);
  });

  await step("read_console_messages sees the page log", async () => {
    const r = await tool("read_console_messages", { tabId, pattern: "submitted" });
    assert.match(textOf(r), /submitted Ada Lovelace/);
  });

  await step("computer screenshot returns a JPEG", async () => {
    const r = await tool("computer", { tabId, action: "screenshot" });
    assert.ok(!r.isError, textOf(r));
    const img = r.content.find((c) => c.type === "image");
    assert.ok(img && img.data.length > 1000, "no image");
    fs.writeFileSync(path.join(tmp, "screenshot.jpg"), Buffer.from(img.data, "base64"));
  });

  await step("computer click by coordinate follows a link", async () => {
    const shot = await tool("computer", { tabId, action: "screenshot" });
    assert.ok(!shot.isError);
    const r = await tool("find", { tabId, query: "second page" });
    const linkRef = textOf(r).match(/\[(ref_\d+)\]/)[1];
    const c = await tool("computer", { tabId, action: "left_click", ref: linkRef });
    assert.ok(!c.isError, textOf(c));
    await sleep(800);
    const ctx = await tool("tabs_context_mcp", {});
    assert.match(textOf(ctx), /Second/);
    const back = await tool("navigate", { tabId, url: "back" });
    assert.ok(!back.isError, textOf(back));
  });

  await step("javascript_tool is off by default", async () => {
    const r = await tool("javascript_tool", { tabId, text: "1+1" });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /turned off/);
  });

  await step("allow all + JavaScript without asking: javascript_tool runs with no approval window", async () => {
    try {
      await setExtensionSettings({ mode: "allow_all", jsEnabled: true, jsNoPrompt: true });
      // A prompt would leave this call waiting; the session never approved JavaScript here.
      const r = await tool("javascript_tool", { tabId, text: "document.title" });
      assert.ok(!r.isError, textOf(r));
      assert.match(textOf(r), /Bridge test page/);
    } finally {
      await setExtensionSettings({ mode: "ask", jsEnabled: false, jsNoPrompt: false });
    }
    const off = await tool("javascript_tool", { tabId, text: "1+1" });
    assert.match(textOf(off), /turned off/);
  });

  await step("tabs outside the session group are refused", async () => {
    const r = await tool("read_page", { tabId: tabId + 1000 });
    assert.equal(r.isError, true);
  });

  await step("browser_batch runs steps in order", async () => {
    const r = await tool("browser_batch", {
      actions: [
        { name: "computer", input: { tabId, action: "scroll", scroll_direction: "down" } },
        { name: "get_page_text", input: { tabId } },
      ],
    });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /#2 get_page_text/);
  });

  // ---------- file_upload ----------
  const files = path.join(tmp, "files");
  fs.mkdirSync(files);
  const f = (name, body) => (fs.writeFileSync(path.join(files, name), body), path.join(files, name));
  const video = f("clip.mp4", Buffer.alloc(2048, 1));
  const a = f("a.txt", "aaa");
  const b = f("b.txt", "bbbb");
  const env = f(".env", "SECRET=1");
  let up = "";
  const upRef = (re) => up.match(re)?.[1];
  const pageLog = async () => textOf(await tool("get_page_text", { tabId }));

  await step("file_upload: setup upload page", async () => {
    const r = await tool("navigate", { tabId, url: `${pageUrl}upload` });
    assert.ok(!r.isError, textOf(r));
    up = textOf(await tool("read_page", { tabId, filter: "interactive" }));
    assert.match(up, /button "Select video"/);
  });

  await step("file_upload: refuses missing files (server) and credential files (extension)", async () => {
    const r1 = await tool("file_upload", { tabId, paths: [path.join(files, "nope.mp4")] });
    assert.equal(r1.isError, true);
    assert.match(textOf(r1), /File not found/);
    const r2 = await tool("file_upload", { tabId, paths: [env] });
    assert.equal(r2.isError, true);
    assert.match(textOf(r2), /credential/);
  });

  await step("file_upload: without ref and with several inputs asks for a ref", async () => {
    const r = await tool("file_upload", { tabId, paths: [a] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /2 file inputs/);
  });

  await step("file_upload: visible input by ref, several files", async () => {
    const r = await tool("file_upload", { tabId, paths: [a, b], ref: upRef(/textbox "Attachment" \[(ref_\d+)\]/) });
    assert.ok(!r.isError, textOf(r));
    assert.match(await pageLog(), /doc:a\.txt\/3,b\.txt\/4/);
  });

  await step("file_upload: hidden input behind a button (TikTok Studio pattern)", async () => {
    const r = await tool("file_upload", { tabId, paths: [video], ref: upRef(/button "Select video" \[(ref_\d+)\]/) });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /file chooser opened by/);
    assert.match(await pageLog(), /video:clip\.mp4\/2048/);
  });

  await step("file_upload: one file only for a single input", async () => {
    const r = await tool("file_upload", { tabId, paths: [a, b], ref: upRef(/button "Select video" \[(ref_\d+)\]/) });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /accepts one file/);
  });

  await step("file_upload: input created on click (file chooser intercepted)", async () => {
    const r = await tool("file_upload", { tabId, paths: [a], ref: upRef(/button "Add photo" \[(ref_\d+)\]/) });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /file chooser opened by/);
    assert.match(await pageLog(), /photo:a\.txt\/3/);
  });

  await step("file_upload: computer click opens a chooser, file_upload without ref answers it", async () => {
    const c = await tool("computer", { tabId, action: "left_click", ref: upRef(/button "Add photo" \[(ref_\d+)\]/) });
    assert.ok(!c.isError, textOf(c));
    assert.match(textOf(c), /opened a file chooser/);
    const r = await tool("file_upload", { tabId, paths: [b] });
    assert.ok(!r.isError, textOf(r));
    assert.match(await pageLog(), /photo:b\.txt\/4/);
  });

  await step("file_upload: drop area without an input", async () => {
    const r = await tool("file_upload", { tabId, paths: [a], ref: upRef(/button "Drop area" \[(ref_\d+)\]/) });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /dropped 1 file/);
    const log = await pageLog();
    assert.match(log, /drop:a\.txt\/3/);
    assert.equal(log.match(/doc:/g).length, 1, "drop must not fall back to an unrelated input");
  });

  await step("file_upload inside browser_batch refuses credential files", async () => {
    const r = await tool("browser_batch", { actions: [{ name: "file_upload", input: { tabId, paths: [env] } }] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /#1 file_upload:\nRefused .*credential/);
  });

  await step("tabs_create_mcp and tabs_close_mcp", async () => {
    const r = await tool("tabs_create_mcp", { url: pageUrl });
    assert.ok(!r.isError, textOf(r));
    const id = Number(textOf(r).match(/tab (\d+)/)[1]);
    const c = await tool("tabs_close_mcp", { tabId: id });
    assert.ok(!c.isError, textOf(c));
  });

  await step("fast pages and missing history return at once; no JavaScript on empty tabs", async () => {
    const t0 = Date.now();
    const r = await tool("tabs_create_mcp", { url: pageUrl });
    assert.ok(!r.isError, textOf(r));
    const id = Number(textOf(r).match(/tab (\d+)/)[1]);
    const fwd = await tool("navigate", { tabId: id, url: "forward" });
    assert.equal(fwd.isError, true);
    assert.match(textOf(fwd), /no page to go forward/);
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
    const blank = await tool("tabs_create_mcp", {});
    const blankId = Number(textOf(blank).match(/tab (\d+)/)[1]);
    await setExtensionSettings({ jsEnabled: true });
    try {
      const js = await tool("javascript_tool", { tabId: blankId, text: "1+1" });
      assert.equal(js.isError, true);
      assert.match(textOf(js), /runs only on a website/);
    } finally {
      await setExtensionSettings({ jsEnabled: false });
    }
    await tool("tabs_close_mcp", { tabId: id });
    await tool("tabs_close_mcp", { tabId: blankId });
  });

  await step("full access: other tabs, no prompts, JavaScript, unmasked fields, key files", async () => {
    // A tab the "user" opened outside the agent's group, on a host this session never approved.
    const outsideUrl = `http://localhost:${server.address().port}/?full-access`;
    const target = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/new?${encodeURIComponent(outsideUrl)}`, { method: "PUT" })).json();
    await sleep(800);
    try {
      await setExtensionSettings({ mode: "full" });
      const ctx = textOf(await tool("tabs_context_mcp", {}));
      assert.match(ctx, /Full access is on/);
      const outsideId = Number(ctx.match(/tabId (\d+)[^\n]*\?full-access/)?.[1]);
      assert.ok(outsideId, ctx);
      // No approval popup: a prompt would leave this call waiting until the step times out.
      const page = await tool("read_page", { tabId: outsideId });
      assert.ok(!page.isError, textOf(page));
      assert.match(textOf(page), /value="hunter2"/);
      const js = await tool("javascript_tool", { tabId: outsideId, text: "document.title" });
      assert.ok(!js.isError, textOf(js));
      assert.match(textOf(js), /Bridge test page/);
      const upload = await tool("file_upload", { tabId, paths: [env], ref: upRef(/textbox "Attachment" \[(ref_\d+)\]/) });
      assert.ok(!upload.isError, textOf(upload));
      assert.match(await pageLog(), /doc:\.env\/8/);

      await setExtensionSettings({ mode: "ask" });
      const back = await tool("read_page", { tabId: outsideId });
      assert.equal(back.isError, true);
      assert.match(textOf(back), /not in this session's tab group/);
      const ctx2 = textOf(await tool("tabs_context_mcp", {}));
      assert.ok(!/Full access/.test(ctx2), ctx2);
    } finally {
      await setExtensionSettings({ mode: "ask" }).catch(() => {});
      await fetch(`http://127.0.0.1:${devtoolsPort}/json/close/${target.id}`).catch(() => {});
      await sleep(300);
    }
  });

  await step("denied site returns a no-workaround message", async () => {
    const pending = tool("navigate", { tabId, url: `http://localhost:${server.address().port}/` });
    await approvePopup("deny");
    const r = await pending;
    assert.equal(r.isError, true);
    assert.match(textOf(r), /explicitly declined/);
  });
  await step("closed approval prompt is reported as closed, not as a click on Deny", async () => {
    const pending = tool("navigate", { tabId, url: `http://localhost:${server.address().port}/?closed` });
    let prompt;
    for (let i = 0; i < 100 && !prompt; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
      prompt = targets.find((x) => x.url.includes("/approve.html"));
      if (!prompt) await sleep(100);
    }
    assert.ok(prompt, "approval popup did not appear");
    await fetch(`http://127.0.0.1:${devtoolsPort}/json/close/${prompt.id}`);
    const r = await pending;
    assert.equal(r.isError, true);
    assert.match(textOf(r), /closed the approval prompt/);
    assert.ok(!/explicitly declined/.test(textOf(r)), textOf(r));
  });
  await step("unanswered approval prompt times out with its own message", async () => {
    await setExtensionSettings({ approvalTimeoutSec: 2 });
    try {
      const r = await tool("navigate", { tabId, url: `http://localhost:${server.address().port}/?timeout` });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /Nobody answered the approval prompt for localhost within 2 seconds/);
      assert.match(textOf(r), /not a refusal/);
      assert.ok(!/explicitly declined/.test(textOf(r)), textOf(r));
      await sleep(300);
      const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
      assert.ok(!targets.some((x) => x.url.includes("/approve.html")), "approval popup left open after timeout");
    } finally {
      await setExtensionSettings({ approvalTimeoutSec: 120 }).catch(() => {});
    }
  });
  await step("request_user_tab: the user picks an open tab, the agent can use it", async () => {
    // A tab the "user" opened, outside any agent group, on a not yet approved host.
    const userUrl = `http://localhost:${server.address().port}/?user-tab`;
    await fetch(`http://127.0.0.1:${devtoolsPort}/json/new?${encodeURIComponent(userUrl)}`, { method: "PUT" });
    await sleep(800);
    const pending = tool("request_user_tab", { reason: "to fill in the order form" });
    let picker;
    for (let i = 0; i < 100 && !picker; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
      picker = targets.find((x) => x.url.includes("/share.html"));
      if (!picker) await sleep(100);
    }
    assert.ok(picker, "tab picker did not open");
    assert.equal(new URL(picker.url).searchParams.get("reason"), "to fill in the order form");
    const expression = `new Promise((resolve) => {
      const go = () => {
        const labels = [...document.querySelectorAll("ul.tabs label")];
        const label = labels.find((l) => l.textContent.includes("?user-tab"));
        if (!label) return setTimeout(go, 50);
        // Checkboxes: leave only this tab selected.
        for (const l of labels) if (l.querySelector("input").checked !== (l === label)) l.querySelector("input").click();
        document.getElementById("share").click();
        resolve(true);
      };
      go();
    })`;
    await evalIn((x) => x.id === picker.id, expression);
    const r = await pending;
    assert.ok(!r.isError, textOf(r));
    const sharedId = Number(textOf(r).match(/shared tab (\d+)/)[1]);
    // No second approval: picking the tab approves its site for this session.
    const page = await tool("read_page", { tabId: sharedId, filter: "interactive" });
    assert.ok(!page.isError, textOf(page));
    assert.match(textOf(page), /Submit order/);
    const ctx = await tool("tabs_context_mcp", {});
    assert.match(textOf(ctx), new RegExp(`tabId ${sharedId}`));
  });

  await step("request_user_tab: the user shares several tabs, also from another window", async () => {
    const base = `http://localhost:${server.address().port}/`;
    await fetch(`http://127.0.0.1:${devtoolsPort}/json/new?${encodeURIComponent(`${base}?multi-a`)}`, { method: "PUT" });
    await inWorker(`chrome.windows.create({ url: ${JSON.stringify(`${base}?multi-b`)} }).then(() => true)`);
    await sleep(800);
    const pending = tool("request_user_tab", { reason: "to compare two pages" });
    const inPicker = (expression) => evalIn((x) => x.url.includes("/share.html"), expression);
    const state = await inPicker(`new Promise((resolve) => {
      const go = () => {
        const labels = [...document.querySelectorAll("ul.tabs label")];
        if (!labels.some((l) => l.textContent.includes("?multi-b"))) return setTimeout(go, 50);
        const all = document.getElementById("all");
        all.click(); // none or one preselected -> select all
        const allCount = document.querySelectorAll("ul.tabs input:checked").length;
        all.click(); // all -> none
        const noneDisabled = document.getElementById("share").disabled;
        for (const l of labels) if (/[?]multi-[ab]/.test(l.textContent)) l.querySelector("input").click();
        resolve({ allCount, total: labels.length, noneDisabled, button: document.getElementById("share").textContent,
          notice: !document.getElementById("multiWindow").hidden });
      };
      go();
    })`);
    assert.equal(state.allCount, state.total, JSON.stringify(state));
    assert.equal(state.noneDisabled, true, JSON.stringify(state));
    assert.match(state.button, /\(2\)/, JSON.stringify(state));
    assert.equal(state.notice, !OPERA, "the other-window notice (tabs move only with tab groups)");
    await inPicker(`(document.getElementById("share").click(), true)`);
    const r = await pending;
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /shared 2 tabs/);
    const ids = [...textOf(r).matchAll(/tabId (\d+)/g)].map((m) => Number(m[1]));
    assert.equal(ids.length, 2, textOf(r));
    const ctx = textOf(await tool("tabs_context_mcp", {}));
    for (const id of ids) assert.match(ctx, new RegExp(`tabId ${id}`));
    // Tab groups: both tabs now sit in one window, the group's. Opera: they stay where they were.
    const windows = await inWorker(`Promise.all(${JSON.stringify(ids)}.map((id) => chrome.tabs.get(id))).then((t) => t.map((x) => x.windowId))`);
    assert.equal(new Set(windows).size, OPERA ? 2 : 1, JSON.stringify(windows));
  });

  await step("request_user_tab: the user declines", async () => {
    const pending = tool("request_user_tab", {});
    for (let i = 0; i < 100; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
      const p = targets.find((x) => x.url.includes("/share.html"));
      if (p) {
        await evalIn((x) => x.id === p.id, `new Promise(r => { const go = () => { const b = document.getElementById("deny"); if (b && b.textContent) { b.click(); r(1); } else setTimeout(go, 50); }; go(); })`);
        break;
      }
      await sleep(100);
    }
    const r = await pending;
    assert.equal(r.isError, true);
    assert.match(textOf(r), /did not share a tab/);
  });

  await step("session name: the T3 thread title names the tab group", async () => {
    fs.writeFileSync(titleFile, JSON.stringify({ thread: { title: "E2E:  nazwa   sesji" } }));
    const r = await tool("tabs_context_mcp", {});
    assert.match(textOf(r), new RegExp(`${GROUP} "e2e · E2E: nazwa sesji"`));
    if (OPERA) return; // no tab groups to name
    const titles = await inWorker(`chrome.tabGroups.query({}).then((g) => g.map((x) => x.title))`);
    assert.ok(titles.includes("e2e · E2E: nazwa sesji"), JSON.stringify(titles));
  });

  await step(OPERA ? "session name: renaming the session in the popup (Opera: no tab groups)" : "session name: renaming the tab group in Chrome renames the session", async () => {
    if (OPERA) {
      const target = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/new?${encodeURIComponent(`chrome-extension://${extId}/popup.html`)}`, { method: "PUT" })).json();
      await inPopup(`chrome.runtime.sendMessage({ type: "rename_session", session: "t3-e2e-thread", name: "Moja nazwa" })`);
      await fetch(`http://127.0.0.1:${devtoolsPort}/json/close/${target.id}`);
      await sleep(300);
    } else {
      await inWorker(`chrome.tabGroups.query({}).then((g) => chrome.tabGroups.update(g.find((x) => x.title.startsWith("e2e · ")).id, { title: "e2e · Moja nazwa" }))`);
      await sleep(300);
    }
    const r = await tool("tabs_context_mcp", {});
    assert.match(textOf(r), new RegExp(`${GROUP} "e2e · Moja nazwa"`));
    const names = await inWorker(`chrome.storage.local.get("sessionNames").then((s) => s.sessionNames)`);
    assert.equal(names["t3-e2e-thread"]?.name, "Moja nazwa");
  });

  await step("popup: lists the session, renames it, releases its tabs", async () => {
    await fetch(`http://127.0.0.1:${devtoolsPort}/json/new?${encodeURIComponent(`chrome-extension://${extId}/popup.html`)}`, { method: "PUT" });
    const shown = await inPopup(`new Promise((r) => { const go = () => { const n = document.querySelector(".session .name"); n && n.textContent ? r({ name: n.textContent, client: document.querySelector(".session .client").textContent, meta: document.querySelector(".session-meta").textContent, status: document.getElementById("status").textContent }) : setTimeout(go, 50); }; go(); })`);
    assert.equal(shown.name, "Moja nazwa");
    assert.equal(shown.client, "e2e");
    assert.match(shown.meta, /tabs_context_mcp/);
    // The support link shows a single "$" ($$ in messages.json) and has its hint.
    const support = await inPopup(`({ text: document.getElementById("support").textContent, title: document.getElementById("support").title, href: document.getElementById("support").href })`);
    assert.match(support.text, /[^$]\$$/);
    assert.ok(support.title.includes("GitHub Sponsors"), support.title);
    assert.equal(support.href, "https://github.com/sponsors/kagrom");
    // Rename through the form; an empty name brings back the T3 thread title.
    await inPopup(`(() => { const li = document.querySelector(".session"); li.querySelector(".rename").click(); li.querySelector(".rename-input").value = ""; li.querySelector(".rename-form").requestSubmit(); return true; })()`);
    await sleep(500);
    let r = await tool("tabs_context_mcp", {});
    assert.match(textOf(r), new RegExp(`${GROUP} "e2e · E2E: nazwa sesji"`));
    await inPopup(`new Promise((r) => { const go = () => { const b = document.querySelector(".session .release"); b && !b.hidden ? (b.click(), r(true)) : setTimeout(go, 50); }; go(); })`);
    await sleep(500);
    r = await tool("tabs_context_mcp", {});
    assert.match(textOf(r), /This session has no tabs yet/);
  });
} catch (err) {
  results.push(`ABORT ${err.message}`);
} finally {
  console.log(results.join("\n"));
  console.log(`artifacts: ${tmp}`);
  mcp.kill();
  chrome.kill();
  server.close();
  const failed = results.some((r) => !r.startsWith("PASS"));
  setTimeout(() => process.exit(failed ? 1 : 0), 500);
}
