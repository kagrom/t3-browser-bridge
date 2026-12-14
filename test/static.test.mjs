// Checks of the repository itself, before anything runs: the manifest, the
// privacy promises (no network), translations and documentation of the tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLS } from "../mcp/tools.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const json = (p) => JSON.parse(read(p));
const manifest = json("extension/manifest.json");
const extFiles = (re) =>
  fs
    .readdirSync(path.join(ROOT, "extension"), { recursive: true })
    .filter((f) => re.test(f) && !f.startsWith("_locales"))
    .map((f) => [f, read(path.join("extension", f))]);

// The id every installation gets (derived from manifest.key). Changing the key
// breaks existing installations, so it must be a deliberate change.
const EXTENSION_ID = "faippejhioddhoefnkipokgfkoklgpga";

test("manifest.json and package.json have the same version", () => {
  assert.equal(manifest.version, json("package.json").version);
});

test("the manifest key pins the extension id", () => {
  const id = crypto
    .createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest("hex")
    .slice(0, 32)
    .split("")
    .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
    .join("");
  assert.equal(id, EXTENSION_ID);
});

test("permissions stay the reviewed set", () => {
  assert.deepEqual([...manifest.permissions].sort(), ["alarms", "debugger", "nativeMessaging", "scripting", "storage", "tabGroups", "tabs"]);
  assert.deepEqual(manifest.host_permissions, ["<all_urls>"]);
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined, "no web page may message the extension");
});

test("the extension cannot connect to the network or load remote code", () => {
  const csp = manifest.content_security_policy.extension_pages;
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  for (const [f, src] of extFiles(/\.js$/)) {
    const code = src.replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /\bfetch\(|XMLHttpRequest|new WebSocket|EventSource|sendBeacon|importScripts\(/, f);
  }
  for (const [f, src] of extFiles(/\.html$/)) {
    assert.doesNotMatch(src, /<(script|link)[^>]+(src|href)="https?:/i, f);
    // The only external link is the GitHub Sponsors page opened by the user.
    const links = [...src.matchAll(/https?:\/\/[^"'\s)]+/g)].map((m) => m[0]);
    assert.deepEqual(links.filter((l) => l !== "https://github.com/sponsors/kagrom"), [], f);
  }
});

test("the locale files are generated from scripts/build-locales.mjs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-locales-"));
  try {
    fs.mkdirSync(path.join(tmp, "scripts"));
    fs.copyFileSync(path.join(ROOT, "scripts/build-locales.mjs"), path.join(tmp, "scripts/build-locales.mjs"));
    execFileSync(process.execPath, [path.join(tmp, "scripts/build-locales.mjs")]);
    for (const lang of ["en", "pl"]) {
      const file = `extension/_locales/${lang}/messages.json`;
      assert.equal(read(file), fs.readFileSync(path.join(tmp, file), "utf8"), `${file} is stale: run npm run build:locales`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("English and Polish have the same messages and placeholders", () => {
  const en = json("extension/_locales/en/messages.json");
  const pl = json("extension/_locales/pl/messages.json");
  assert.deepEqual(Object.keys(pl).sort(), Object.keys(en).sort());
  for (const k of Object.keys(en)) {
    assert.deepEqual(Object.keys(pl[k].placeholders || {}), Object.keys(en[k].placeholders || {}), k);
    assert.ok(pl[k].message.trim(), `${k} is empty in Polish`);
  }
});

test("every message the extension uses exists", () => {
  const en = json("extension/_locales/en/messages.json");
  const used = new Set();
  for (const [, src] of extFiles(/\.(js|html)$/)) {
    for (const m of src.matchAll(/data-i18n="([A-Za-z]+)"|\bt\("([A-Za-z]+)"|getMessage\("([A-Za-z]+)"/g)) used.add(m[1] || m[2] || m[3]);
  }
  for (const m of read("extension/manifest.json").matchAll(/__MSG_([A-Za-z]+)__/g)) used.add(m[1]);
  assert.ok(used.size > 30, `found only ${used.size} keys; is the pattern still right?`);
  const missing = [...used].filter((k) => !(k in en));
  assert.deepEqual(missing, []);
});

test("every MCP tool has a handler", () => {
  const src = read("extension/tools.js");
  const block = src.slice(src.indexOf("const HANDLERS = {"), src.indexOf("\n};", src.indexOf("const HANDLERS = {")));
  const inExtension = new Set([...block.matchAll(/^ {2}(?:async )?([a-z_]+)\b/gm)].map((m) => m[1]));
  const inServer = new Set(["browser_status", "list_browsers", "switch_browser"]);
  for (const { name } of TOOLS) assert.ok(inExtension.has(name) || inServer.has(name), `${name} has no handler`);
  for (const name of inExtension) assert.ok(TOOLS.some((t) => t.name === name), `${name} is handled but not offered to agents`);
});

test("every MCP tool is documented in both READMEs", () => {
  for (const readme of ["README.md", "README.pl.md"]) {
    const text = read(readme);
    for (const { name } of TOOLS) assert.ok(text.includes(`\`${name}\``), `${name} missing in ${readme}`);
  }
});

test("every tool has a description and an object input schema", () => {
  const names = new Set();
  for (const t of TOOLS) {
    assert.ok(!names.has(t.name), `duplicate tool ${t.name}`);
    names.add(t.name);
    assert.ok(t.description?.length > 20, `${t.name} needs a description`);
    assert.equal(t.inputSchema?.type, "object", `${t.name} input schema`);
  }
});
