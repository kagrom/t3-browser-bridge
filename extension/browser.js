// Which Chromium browser runs the extension, and what it supports.
const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand);
const ua = navigator.userAgent || "";

function detectName() {
  const opera = brands.find((b) => /^Opera/.test(b));
  if (opera) return opera; // "Opera", "Opera GX"
  if (/ OPR\//.test(ua)) return "Opera";
  if (brands.includes("Microsoft Edge") || / Edg\//.test(ua)) return "Edge";
  if (brands.includes("Brave")) return "Brave";
  if (brands.some((b) => /^Google Chrome/.test(b))) return "Chrome";
  return "Chromium";
}

export const BROWSER_NAME = detectName();
export const BROWSER_VERSION = ua.match(/Chrome\/[\d.]+/)?.[0] || "";

// Opera has chrome.tabs.group, but it does nothing (the tab stays ungrouped and
// the returned group id is unknown to chrome.tabGroups). There the extension
// keeps each session's tabs on its own list instead of a tab group.
export const USE_GROUPS = !/^Opera/.test(BROWSER_NAME);
