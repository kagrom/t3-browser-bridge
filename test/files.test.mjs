// Path checks for file_upload (done in the MCP server, before Chrome).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveUploadPaths, prepareArgs, isSensitive } from "../mcp/files.mjs";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-files-")));
const put = (rel, body = "x") => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
};

test("resolves real paths and follows symlinks", () => {
  const video = put("clip.mp4");
  const link = path.join(dir, "link.mp4");
  fs.symlinkSync(video, link);
  assert.deepEqual(resolveUploadPaths([link]), [video]);
  assert.deepEqual(resolveUploadPaths(video), [video]);
});

test("refuses missing files, directories and empty input", () => {
  assert.throws(() => resolveUploadPaths([path.join(dir, "nope")]), /File not found/);
  assert.throws(() => resolveUploadPaths([dir]), /Not a regular file/);
  assert.throws(() => resolveUploadPaths([]), /needs "paths"/);
});

test("refuses credential files, also through a symlink", () => {
  for (const rel of [".ssh/config", ".env", ".env.local", "id_ed25519", "server.pem", ".aws/credentials", ".config/gh/hosts.yml"]) {
    assert.throws(() => resolveUploadPaths([put(rel)]), /credential/, rel);
  }
  const link = path.join(dir, "harmless.txt");
  fs.symlinkSync(path.join(dir, ".ssh/config"), link);
  assert.throws(() => resolveUploadPaths([link]), /credential/);
});

test("prepareArgs marks credential files for the extension to decide", () => {
  const ok = put("ok.txt");
  const env = put(".env");
  const out = prepareArgs("file_upload", { tabId: 1, paths: [ok, env], sensitivePaths: [] });
  assert.deepEqual(out.paths, [ok, env]);
  assert.deepEqual(out.sensitivePaths, [env]);
  assert.deepEqual(prepareArgs("file_upload", { paths: [ok], sensitivePaths: ["x"] }).sensitivePaths, []);
});

test("prepareArgs checks file_upload steps inside browser_batch", () => {
  const ok = put("ok.txt");
  const out = prepareArgs("browser_batch", { actions: [{ name: "computer", input: { action: "wait" } }, { name: "file_upload", input: { tabId: 1, paths: [ok] } }] });
  assert.deepEqual(out.actions[1].input.paths, [ok]);
  assert.deepEqual(out.actions[1].input.sensitivePaths, []);
  assert.deepEqual(prepareArgs("browser_batch", { actions: [{ name: "file_upload", input: { paths: [put(".env")] } }] }).actions[0].input.sensitivePaths, [path.join(dir, ".env")]);
  assert.throws(() => prepareArgs("browser_batch", { actions: [{ name: "file_upload", input: { paths: [path.join(dir, "nope")] } }] }), /step #1/);
  assert.deepEqual(prepareArgs("navigate", { url: "x" }), { url: "x" });
});

test("credential folders are recognised in any letter case", () => {
  for (const rel of [".SSH/config", ".Aws/credentials", ".Config/GH/hosts.yml", "KEYCHAINS/login.keychain-db"]) {
    assert.ok(isSensitive(path.join(dir, rel)), rel);
  }
});

test("a differently cased path cannot get around the check (case-insensitive disks)", { skip: process.platform !== "darwin" && "macOS disks are case-insensitive by default" }, () => {
  const real = put(".ssh/known_hosts");
  const shouted = path.join(dir, ".SSH", "known_hosts");
  assert.throws(() => resolveUploadPaths([shouted]), /credential/);
  assert.deepEqual(resolveUploadPaths([shouted], { allowSensitive: true }), [real], "the on-disk spelling is returned");
});
