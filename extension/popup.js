const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);

const $ = (id) => document.getElementById(id);

async function render() {
  const s = await chrome.storage.local.get(["mode", "jsEnabled", "allowedSites", "blockedPatterns", "paused"]);
  const st = await chrome.runtime.sendMessage({ type: "get_status" }).catch(() => ({ connected: false }));

  $("dot").className = `dot ${s.paused ? "warn" : st.connected ? "ok" : ""}`;
  $("status").textContent = s.paused ? t("popupPaused") : st.connected ? t("popupConnected") : t("popupDisconnected");
  $("stop").hidden = !!s.paused;
  $("resume").hidden = !s.paused;

  $("mode").value = s.mode || "ask";
  $("js").checked = !!s.jsEnabled;
  $("blocked").value = (s.blockedPatterns || []).join("\n");

  const sites = Object.entries(s.allowedSites || {});
  const list = $("sites");
  list.replaceChildren();
  if (!sites.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = t("popupNoSites");
    list.append(li);
  }
  for (const [host, grant] of sites) {
    const li = document.createElement("li");
    const name = document.createElement("code");
    name.textContent = grant.js ? `${host}  (+JS)` : host;
    const rm = document.createElement("button");
    rm.textContent = t("popupRemove");
    rm.addEventListener("click", async () => {
      const cur = (await chrome.storage.local.get("allowedSites")).allowedSites || {};
      delete cur[host];
      await chrome.storage.local.set({ allowedSites: cur });
      render();
    });
    li.append(name, rm);
    list.append(li);
  }
}

// Share the tab the popup was opened from with an agent session that has a group.
async function renderShare() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const box = $("shareSessions");
  box.replaceChildren();
  $("shareMsg").textContent = "";
  if (!tab || !/^https?:/.test(tab.url || "")) {
    $("shareTab").textContent = t("popupShareUnsupported");
    return;
  }
  $("shareTab").textContent = tab.title || tab.url;
  const sessions = (await chrome.runtime.sendMessage({ type: "list_sessions" }).catch(() => [])) || [];
  if (!sessions.length) {
    $("shareMsg").textContent = t("popupShareNoSessions");
    return;
  }
  for (const s of sessions) {
    const b = document.createElement("button");
    b.textContent = t("popupShareTo", [s.label]);
    b.addEventListener("click", async () => {
      const r = await chrome.runtime.sendMessage({ type: "share_tab_with_session", session: s.session, tabId: tab.id });
      $("shareMsg").textContent = r?.ok ? t("popupShared", [s.label]) : r?.error || "Error";
    });
    box.append(b);
  }
}

$("stop").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "user_stop" }).catch(() => {});
  setTimeout(render, 200);
});
$("resume").addEventListener("click", async () => {
  await chrome.storage.local.set({ paused: false });
  chrome.runtime.sendMessage({ type: "settings_changed" }).catch(() => {});
  chrome.runtime.sendMessage({ type: "reconnect" }).catch(() => {});
  render();
});
$("mode").addEventListener("change", () => chrome.storage.local.set({ mode: $("mode").value }));
$("js").addEventListener("change", () => chrome.storage.local.set({ jsEnabled: $("js").checked }));
$("save").addEventListener("click", async () => {
  const blockedPatterns = $("blocked").value.split("\n").map((l) => l.trim()).filter(Boolean);
  await chrome.storage.local.set({ blockedPatterns });
  $("saved").textContent = t("popupSaved");
  setTimeout(() => ($("saved").textContent = ""), 1500);
});

render();
renderShare();
