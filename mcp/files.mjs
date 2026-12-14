// Local file checks for file_upload. The extension cannot see the disk, so
// the MCP server resolves and validates paths before they reach Chrome.
// Chrome then reads the files itself (DOM.setFileInputFiles): only paths
// cross the bridge, so large videos are fine. Key and credential files are
// marked in sensitivePaths; the extension refuses them unless the user turned
// on full access there (the server does not know the extension's settings).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_FILES = 50;

// Credentials and keys an agent should never upload to a website.
const SENSITIVE_DIRS = [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".t3-chrome-bridge", "Keychains"];
const SENSITIVE_DIR_PAIRS = [[".config", "gcloud"], [".config", "gh"]];
const SENSITIVE_NAME = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|keychain-db))$/i;

// Case-insensitive: macOS and Windows file systems usually are, so ~/.SSH is ~/.ssh.
const DIRS_LOWER = SENSITIVE_DIRS.map((d) => d.toLowerCase());
export function isSensitive(realPath) {
  const parts = realPath.split(path.sep).map((p) => p.toLowerCase());
  if (parts.some((p) => DIRS_LOWER.includes(p))) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (SENSITIVE_DIR_PAIRS.some(([a, b]) => parts[i] === a && parts[i + 1] === b)) return true;
  }
  return SENSITIVE_NAME.test(path.basename(realPath));
}

export function resolveUploadPaths(input, { allowSensitive = false } = {}) {
  const list = typeof input === "string" ? [input] : input;
  if (!Array.isArray(list) || list.length === 0 || list.some((p) => typeof p !== "string" || !p.trim())) {
    throw new Error('file_upload needs "paths": a list of absolute file paths on this computer.');
  }
  if (list.length > MAX_FILES) throw new Error(`file_upload accepts at most ${MAX_FILES} files at once.`);
  return list.map((raw) => {
    const p = raw.trim().replace(/^~(?=$|\/)/, os.homedir());
    const abs = path.resolve(p);
    let real;
    try {
      // .native returns the on-disk spelling (~/.SSH -> ~/.ssh on macOS).
      real = fs.realpathSync.native(abs);
    } catch {
      throw new Error(`File not found: ${abs}`);
    }
    if (!fs.statSync(real).isFile()) throw new Error(`Not a regular file: ${real}`);
    if (!allowSensitive && isSensitive(real)) {
      throw new Error(`Refused to upload ${real}: it looks like a credential or key file. Ask the user to upload it themselves if they really want to.`);
    }
    return real;
  });
}

// Rewrites tool arguments that carry local paths (also inside browser_batch).
export function prepareArgs(name, args) {
  if (name === "file_upload") {
    const paths = resolveUploadPaths(args?.paths, { allowSensitive: true });
    // Always set by the server, so an agent cannot pass an empty list itself.
    return { ...args, paths, sensitivePaths: paths.filter(isSensitive) };
  }
  if (name === "browser_batch" && Array.isArray(args?.actions)) {
    return {
      ...args,
      actions: args.actions.map((step, i) => {
        try {
          return step?.name === "file_upload" ? { ...step, input: prepareArgs(step.name, step.input || {}) } : step;
        } catch (err) {
          throw new Error(`browser_batch step #${i + 1}: ${err.message}`);
        }
      }),
    };
  }
  return args;
}
