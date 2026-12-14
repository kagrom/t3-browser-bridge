// Shared helpers for the native messaging host and the MCP server.
// Transport between them: newline-delimited JSON over a Unix domain socket
// in a 0700 directory owned by the user. No TCP port, no network.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

export const HOST_NAME = "com.t3code.chrome_bridge";
export const BRIDGE_DIR =
  process.env.T3_CHROME_BRIDGE_DIR || path.join(os.homedir(), ".t3-chrome-bridge");
export const SOCKET_PREFIX = "bridge-";

export function ensureBridgeDir() {
  fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(BRIDGE_DIR, 0o700);
}

// Unix socket paths are limited to ~104 bytes on macOS.
export function socketPathFor(pid) {
  return path.join(BRIDGE_DIR, `${SOCKET_PREFIX}${pid}.sock`);
}

// The directory must be ours, private and not a symlink; otherwise another
// local user could plant a fake host and read tool calls.
export function bridgeDirIsSafe() {
  try {
    const st = fs.lstatSync(BRIDGE_DIR);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

// Live sockets, newest first. Stale ones are removed by the connecting side.
export function listSockets() {
  if (!bridgeDirIsSafe()) return [];
  let names = [];
  try {
    names = fs.readdirSync(BRIDGE_DIR);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(SOCKET_PREFIX) && n.endsWith(".sock"))
    .map((n) => {
      const p = path.join(BRIDGE_DIR, n);
      let mtime = 0;
      try {
        mtime = fs.statSync(p).mtimeMs;
      } catch {}
      return { path: p, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .map((s) => s.path);
}

// Splits a byte stream into newline-delimited JSON messages.
export function lineReader(onMessage) {
  let buf = "";
  // A multi-byte character (Polish letters, emoji) can be split between two
  // chunks; the decoder keeps the partial bytes for the next chunk.
  const decoder = new StringDecoder("utf8");
  return (chunk) => {
    buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (err) {
        logLine(`bad json line: ${err.message}`);
      }
    }
  };
}

const MAX_LOG_BYTES = 1024 * 1024;

export function logLine(msg) {
  try {
    ensureBridgeDir();
    const file = path.join(BRIDGE_DIR, "bridge.log");
    // Keep one previous log; the log never grows past ~2 MB.
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${msg}\n`);
  } catch {
    // Logging is best effort; it must never break the bridge.
  }
}
