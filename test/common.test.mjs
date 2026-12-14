// Shared transport helpers (host/common.mjs): newline-delimited JSON framing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Bad lines are logged; keep the log in a temporary folder.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3cb-common-"));
process.env.T3_CHROME_BRIDGE_DIR = path.join(dir, "b");
const { lineReader } = await import("../host/common.mjs");

function collect() {
  const got = [];
  return { got, feed: lineReader((m) => got.push(m)) };
}

test("messages split across chunks are joined", () => {
  const { got, feed } = collect();
  const bytes = Buffer.from(JSON.stringify({ a: 1 }) + "\n" + JSON.stringify({ b: 2 }) + "\n");
  for (let i = 0; i < bytes.length; i += 3) feed(bytes.subarray(i, i + 3));
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }]);
});

test("a multi-byte character split between chunks stays intact", () => {
  const { got, feed } = collect();
  const text = "Zażółć gęślą jaźń … 🙂";
  const bytes = Buffer.from(JSON.stringify({ text }) + "\n");
  // Cut inside every multi-byte sequence, one byte at a time.
  for (let i = 0; i < bytes.length; i++) feed(bytes.subarray(i, i + 1));
  assert.deepEqual(got, [{ text }]);
});

test("bad and empty lines are skipped, the stream goes on", () => {
  const { got, feed } = collect();
  feed(Buffer.from('\n{not json}\n   \n{"ok":true}\n'));
  assert.deepEqual(got, [{ ok: true }]);
  assert.match(fs.readFileSync(path.join(dir, "b", "bridge.log"), "utf8"), /bad json line/);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
