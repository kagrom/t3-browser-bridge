// Native messaging host. The browser (Chrome, Opera...) starts it (chrome.runtime.connectNative) and
// keeps it alive while the extension holds the port. The host listens on a
// Unix socket so that any number of MCP servers (one per agent session in
// T3 Code) can reach the extension. It only relays messages.
//
// Chrome -> host: 4-byte little-endian length + UTF-8 JSON (stdin)
// host -> Chrome: same framing (stdout), max 1 MB per message
// MCP server <-> host: newline-delimited JSON over the socket
import net from "node:net";
import fs from "node:fs";
import {
  ensureBridgeDir,
  socketPathFor,
  lineReader,
  logLine,
} from "./common.mjs";

const SOCKET_PATH = socketPathFor(process.pid);
const clients = new Map(); // clientId -> socket
const pending = new Map(); // globalId -> { clientId, id }
let extensionInfo = null;
let nextClientId = 1;
let nextGlobalId = 1;

// ---------- Chrome side (native messaging framing) ----------
function sendToExtension(msg) {
  const json = Buffer.from(JSON.stringify(msg), "utf8");
  if (json.length > 1024 * 1024) {
    logLine(`message to extension too large (${json.length} B), dropped`);
    return false;
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
  return true;
}

let inBuf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32LE(0);
    if (inBuf.length < 4 + len) break;
    const body = inBuf.subarray(4, 4 + len);
    inBuf = inBuf.subarray(4 + len);
    try {
      handleExtensionMessage(JSON.parse(body.toString("utf8")));
    } catch (err) {
      logLine(`bad message from extension: ${err.message}`);
    }
  }
});
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);

function handleExtensionMessage(msg) {
  switch (msg.type) {
    case "hello":
      extensionInfo = { version: msg.version, name: typeof msg.name === "string" ? msg.name.slice(0, 40) : undefined, browser: msg.browser, since: Date.now() };
      logLine(`extension connected v${msg.version} (${extensionInfo.name || msg.browser || "?"})`);
      sendToExtension({ type: "hello_ack", socket: SOCKET_PATH });
      break;
    case "ping":
      sendToExtension({ type: "pong" });
      break;
    case "tool_response": {
      const route = pending.get(msg.id);
      if (!route) return;
      pending.delete(msg.id);
      const sock = clients.get(route.clientId);
      if (sock) writeLine(sock, { type: "tool_response", id: route.id, result: msg.result });
      break;
    }
    case "event": {
      // Broadcast (e.g. "paused by user") to all MCP clients.
      for (const sock of clients.values()) writeLine(sock, msg);
      break;
    }
    default:
      logLine(`unknown extension message type ${msg.type}`);
  }
}

// ---------- MCP side (Unix socket) ----------
function writeLine(sock, msg) {
  try {
    sock.write(JSON.stringify(msg) + "\n");
  } catch (err) {
    logLine(`socket write failed: ${err.message}`);
  }
}

ensureBridgeDir();
try {
  fs.unlinkSync(SOCKET_PATH);
} catch {}

const server = net.createServer((sock) => {
  const clientId = nextClientId++;
  clients.set(clientId, sock);
  sock.on(
    "data",
    lineReader((msg) => {
      if (msg.type === "status") {
        writeLine(sock, {
          type: "status",
          id: msg.id,
          extension: extensionInfo,
          hostPid: process.pid,
          clients: clients.size,
        });
        return;
      }
      if (msg.type === "tool_request") {
        const globalId = nextGlobalId++;
        pending.set(globalId, { clientId, id: msg.id });
        const ok = sendToExtension({
          type: "tool_request",
          id: globalId,
          tool: msg.tool,
          args: msg.args || {},
          session: msg.session || `client-${clientId}`,
          sessionName: typeof msg.sessionName === "string" ? msg.sessionName.slice(0, 80) : "",
          client: msg.client || "unknown",
        });
        if (!ok) {
          pending.delete(globalId);
          writeLine(sock, {
            type: "tool_response",
            id: msg.id,
            result: { isError: true, content: [{ type: "text", text: "Request too large." }] },
          });
        }
      }
    }),
  );
  const drop = () => {
    clients.delete(clientId);
    for (const [gid, route] of pending) if (route.clientId === clientId) pending.delete(gid);
  };
  sock.on("close", drop);
  sock.on("error", drop);
});

server.listen(SOCKET_PATH, () => {
  fs.chmodSync(SOCKET_PATH, 0o600);
  logLine(`listening on ${SOCKET_PATH}`);
});
server.on("error", (err) => {
  logLine(`socket server error: ${err.message}`);
  process.exit(1);
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  for (const [gid, route] of pending) {
    const sock = clients.get(route.clientId);
    if (sock)
      writeLine(sock, {
        type: "tool_response",
        id: route.id,
        result: { isError: true, content: [{ type: "text", text: "The browser extension disconnected." }] },
      });
    pending.delete(gid);
  }
  try {
    server.close();
  } catch {}
  try {
    fs.unlinkSync(SOCKET_PATH);
  } catch {}
  logLine("host exiting");
  setTimeout(() => process.exit(0), 50);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
