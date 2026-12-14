// Settings (chrome.storage.local) and site permissions.
//
// mode "ask"       - each new site asks the user (default)
// mode "allow_all" - no prompts (blocked patterns still apply)
// mode "full"      - full access: no prompts, javascript_tool everywhere,
//                    every open tab, unmasked fields, key files in file_upload
//                    (blocked patterns and the Stop button still apply)
// allowedSites     - { "example.com": { js: false } } granted with "Always allow"
// blockedPatterns  - wildcard host/path patterns the agent may never open
// jsEnabled        - javascript_tool is off unless the user turns it on
// jsNoPrompt       - with mode "allow_all" and jsEnabled: javascript_tool runs
//                    on every site without a per-site prompt (blocked patterns apply)
export const settings = {
  mode: "ask",
  jsEnabled: false,
  jsNoPrompt: false,
  allowedSites: {},
  blockedPatterns: [],
  paused: false,
  // Seconds the approval prompt waits for an answer (no UI; tests shorten it).
  approvalTimeoutSec: 120,
};

export const isFullAccess = () => settings.mode === "full";

export async function loadSettings() {
  const s = await chrome.storage.local.get(Object.keys(settings));
  Object.assign(settings, s);
  return settings;
}

const sessionGrants = new Map(); // session -> Set("host" | "host#js")
const pendingApprovals = new Map(); // approvalId -> { resolve, key }
const inflight = new Map(); // `${session}|${key}` -> Promise<boolean>

// The user shared a tab with this session: its site counts as approved for it.
export function grantSession(session, host) {
  if (!host) return;
  if (!sessionGrants.has(session)) sessionGrants.set(session, new Set());
  sessionGrants.get(session).add(host);
}

// The user released the session's tabs in the popup: forget its session approvals.
export function revokeSession(session) {
  sessionGrants.delete(session);
}

export function hostOf(url) {
  try {
    const u = new URL(url);
    // "bank.com." is the same site as "bank.com" (fully qualified DNS name).
    if (u.protocol === "http:" || u.protocol === "https:") return u.hostname.replace(/\.+$/, "");
    return null;
  } catch {
    return null;
  }
}

function wildcardToRegExp(pattern) {
  const esc = pattern.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`, "i");
}

export function isBlocked(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.replace(/\.+$/, "");
  const target = `${host}${u.pathname}`;
  // A pattern with a path ("example.com/admin*") matches host + path; a host
  // pattern matches only the host, so "*.bank.com" does not hit evil.org/a.bank.com.
  const matches = (pattern) => wildcardToRegExp(pattern).test(pattern.includes("/") ? target : host);
  return settings.blockedPatterns.some((p) => {
    const pattern = p.trim();
    if (!pattern) return false;
    // "*.bank.com" also covers bank.com itself, as people expect.
    return matches(pattern) || (pattern.startsWith("*.") && matches(pattern.slice(2)));
  });
}

// Pages without a site (about:blank, chrome://newtab) need no approval.
export function isNeutralUrl(url) {
  return !url || url === "about:blank" || url.startsWith("chrome://newtab") || url.startsWith("chrome-search://");
}

/**
 * Ensure the session may act on `url`. kind: "site" | "js".
 * Returns null when allowed, or an error string for the agent.
 */
export async function checkPermission(url, kind, ctx) {
  if (settings.paused) {
    return "The user stopped browser control in this browser. Ask the user to resume it in the T3 Browser Bridge popup.";
  }
  const full = isFullAccess();
  if (kind === "js" && !settings.jsEnabled && !full) {
    return "javascript_tool is turned off. The user can turn it on in the T3 Browser Bridge options.";
  }
  if (isNeutralUrl(url)) {
    // JavaScript on an empty page has no site to approve; it could navigate
    // or send requests past the approval prompt.
    if (kind === "js" && !full) return "javascript_tool runs only on a website. Open the page first, then retry.";
    return null;
  }
  const host = hostOf(url);
  if (!host) return `This page (${url.slice(0, 80)}) cannot be controlled by the extension.`;
  if (isBlocked(url)) return `The user blocked ${host} in T3 Browser Bridge. Do not try to reach it another way.`;
  if (full) return null;

  const site = settings.allowedSites[host];
  if (kind === "site" && (settings.mode === "allow_all" || site)) return null;
  if (kind === "js" && (site?.js || (settings.mode === "allow_all" && settings.jsNoPrompt))) return null;

  const key = kind === "js" ? `${host}#js` : host;
  if (sessionGrants.get(ctx.session)?.has(key)) return null;

  const flightKey = `${ctx.session}|${key}`;
  if (!inflight.has(flightKey)) {
    inflight.set(
      flightKey,
      askUser({ host, kind, key, ctx }).finally(() => inflight.delete(flightKey)),
    );
  }
  const outcome = await inflight.get(flightKey);
  return outcome === "allowed" ? null : approvalError(outcome, host, kind);
}

// Only a click on "Deny" is an explicit refusal. An unanswered or closed prompt
// says so, so the agent does not tell the user they refused.
function approvalError(outcome, host, kind) {
  const what = `${host}${kind === "js" ? " (JavaScript)" : ""}`;
  switch (outcome) {
    case "timeout":
      return `Nobody answered the approval prompt for ${what} within ${approvalTimeoutSec()} seconds; the user may be away from the computer. This is not a refusal. Ask the user to watch for the prompt in the browser, then retry, or to allow the site in the T3 Browser Bridge options.`;
    case "closed":
      return `The user closed the approval prompt for ${what} without allowing it. Do not attempt workarounds; ask the user how to proceed.`;
    case "error":
      return `The approval prompt for ${what} could not be opened in this browser. Ask the user to allow the site in the T3 Browser Bridge options, then retry.`;
    default:
      return `The user has explicitly declined access to ${what}. Do not attempt workarounds; ask the user how to proceed.`;
  }
}

function approvalTimeoutSec() {
  const s = Number(settings.approvalTimeoutSec);
  return Number.isFinite(s) && s > 0 ? s : 120;
}

async function askUser({ host, kind, key, ctx }) {
  const id = crypto.randomUUID();
  const params = new URLSearchParams({ id, host, kind, client: ctx.label || ctx.client || "", session: ctx.session || "" });
  return new Promise((resolve) => {
    // Register before opening the window: a fast click must not be lost.
    let winId = null;
    const timer = setTimeout(() => finish("timeout"), approvalTimeoutSec() * 1000);
    const onClosed = (wid) => {
      if (wid === winId) finish("closed");
    };
    pendingApprovals.set(id, { finish });
    chrome.windows.onRemoved.addListener(onClosed);
    chrome.windows
      .create({ url: chrome.runtime.getURL(`approve.html?${params}`), type: "popup", width: 460, height: 400, focused: true })
      .then((win) => {
        winId = win.id;
        if (!pendingApprovals.has(id)) chrome.windows.remove(win.id).catch(() => {});
      })
      .catch(() => finish("error"));
    async function finish(decision) {
      if (!pendingApprovals.has(id)) return;
      pendingApprovals.delete(id);
      clearTimeout(timer);
      chrome.windows.onRemoved.removeListener(onClosed);
      if (winId !== null) chrome.windows.remove(winId).catch(() => {});
      if (decision === "once") {
        if (!sessionGrants.has(ctx.session)) sessionGrants.set(ctx.session, new Set());
        sessionGrants.get(ctx.session).add(key);
      } else if (decision === "always") {
        const sites = { ...settings.allowedSites };
        sites[host] = { ...(sites[host] || {}), ...(kind === "js" ? { js: true } : {}) };
        settings.allowedSites = sites;
        await chrome.storage.local.set({ allowedSites: sites });
      }
      resolve(decision === "once" || decision === "always" ? "allowed" : decision);
    }
  });
}

// Only the extension's own pages (the approval window) may answer, not content scripts.
export const fromExtensionPage = (sender) => typeof sender?.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "approval_decision" && fromExtensionPage(sender)) pendingApprovals.get(msg.id)?.finish(msg.decision);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  for (const [k, v] of Object.entries(changes)) if (k in settings) settings[k] = v.newValue ?? settings[k];
});
