// scripts/install.mjs on a copy of the repository and a fake home directory:
// the user's real browsers and the real repository are never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_ID = "faippejhioddhoefnkipokgfkoklgpga";
const HOST = "com.t3code.chrome_bridge.json";
const CHROME = { darwin: "Library/Application Support/Google/Chrome", linux: ".config/google-chrome" }[process.platform];

function sandbox() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-install-")));
  const repo = path.join(tmp, "repo");
  const home = path.join(tmp, "home");
  for (const f of ["scripts/install.mjs", "extension/manifest.json", "host/native-host.mjs"]) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(repo, f));
  }
  fs.mkdirSync(home);
  const run = (...args) =>
    execFileSync(process.execPath, [path.join(repo, "scripts/install.mjs"), ...args], { env: { ...process.env, HOME: home }, encoding: "utf8", stdio: "pipe" });
  return { tmp, repo, home, run, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test("install registers the host for the stable id and changes no tracked file", { skip: !CHROME && "macOS and Linux only" }, () => {
  const s = sandbox();
  try {
    fs.mkdirSync(path.join(s.home, CHROME), { recursive: true });
    const manifestBefore = fs.readFileSync(path.join(s.repo, "extension/manifest.json"), "utf8");
    const out = s.run("--print-mcp");

    assert.match(out, new RegExp(`Extension id: ${EXTENSION_ID}`));
    for (const agent of [/claude mcp add --scope user t3-chrome/, /\[mcp_servers\.t3-chrome\]/, /"type": "local"/, /"mcpServers"/]) assert.match(out, agent);
    assert.equal(fs.readFileSync(path.join(s.repo, "extension/manifest.json"), "utf8"), manifestBefore, "manifest.json must not change");
    assert.equal(fs.existsSync(path.join(s.repo, ".extension-key.pem")), false, "no private key is created");

    const host = JSON.parse(fs.readFileSync(path.join(s.home, CHROME, "NativeMessagingHosts", HOST), "utf8"));
    assert.deepEqual(host.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
    assert.equal(host.type, "stdio");
    assert.equal(host.path, path.join(s.repo, "host/launch-host.sh"));

    const launcher = fs.readFileSync(host.path, "utf8");
    assert.ok(launcher.includes(`exec "${process.execPath}"`), "launcher uses an absolute node path");
    assert.ok(fs.statSync(host.path).mode & 0o100, "launcher is executable");

    // Running it again gives the same result (safe to repeat after a Node update).
    s.run();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.home, CHROME, "NativeMessagingHosts", HOST), "utf8")), host);

    s.run("--uninstall");
    assert.equal(fs.existsSync(path.join(s.home, CHROME, "NativeMessagingHosts", HOST)), false);
    assert.equal(fs.existsSync(host.path), false, "the launcher is removed too");
  } finally {
    s.cleanup();
  }
});

test("install stops with a clear message when no browser is installed", { skip: !CHROME && "macOS and Linux only" }, () => {
  const s = sandbox();
  try {
    assert.throws(() => s.run(), (err) => err.status === 1 && /No supported browser found/.test(err.stderr));
    assert.equal(fs.existsSync(path.join(s.home, CHROME)), false, "no browser folder is created");
  } finally {
    s.cleanup();
  }
});

test("with only Opera installed the host goes to Chrome's folder (macOS)", { skip: process.platform !== "darwin" && "Opera path is checked on macOS only" }, () => {
  const s = sandbox();
  try {
    fs.mkdirSync(path.join(s.home, "Library/Application Support/com.operasoftware.Opera"), { recursive: true });
    s.run();
    assert.ok(fs.existsSync(path.join(s.home, CHROME, "NativeMessagingHosts", HOST)));
  } finally {
    s.cleanup();
  }
});
