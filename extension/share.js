// Tab picker for request_user_tab: the user chooses one or more of their open tabs.
const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);

const q = new URLSearchParams(location.search);
const id = q.get("id");
// Window that holds the session's tab group, if it has one: grouped tabs move there.
const groupWindow = q.get("groupWindow") ? Number(q.get("groupWindow")) : null;
const movesTabs = q.get("moves") !== "0"; // false where tab groups do not work (Opera)
document.getElementById("body").textContent = t("shareBody", [q.get("client") || "agent"]);
if (q.get("reason")) {
  const r = document.getElementById("reason");
  r.textContent = t("shareReason", [q.get("reason")]);
  r.hidden = false;
}

const shareBtn = document.getElementById("share");
const allBox = document.getElementById("all");
let tabs = []; // in display order
const selected = new Set();

function update() {
  const chosen = tabs.filter((tab) => selected.has(tab.id));
  shareBtn.textContent = t("shareButton", [String(chosen.length)]);
  shareBtn.disabled = chosen.length === 0;
  allBox.checked = chosen.length > 0 && chosen.length === tabs.length;
  allBox.indeterminate = chosen.length > 0 && chosen.length < tabs.length;
  for (const box of document.querySelectorAll("ul.tabs input")) box.checked = selected.has(Number(box.value));
  // Tabs are adopted in display order; without a group the first one decides the window.
  const target = groupWindow ?? chosen[0]?.windowId;
  document.getElementById("multiWindow").hidden = !movesTabs || !chosen.some((tab) => tab.windowId !== target);
}

async function render() {
  const self = await chrome.windows.getCurrent();
  const all = await chrome.tabs.query({});
  // The tab the user was looking at: active tab of the last focused normal window.
  const normal = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter((w) => w.id !== self.id);
  const focusedWin = normal.find((w) => w.focused) || normal[0];
  tabs = all
    .filter((tab) => tab.windowId !== self.id && /^https?:/.test(tab.url || ""))
    .sort((a, b) => {
      const score = (x) => (x.active && x.windowId === focusedWin?.id ? 0 : x.active ? 1 : 2);
      return score(a) - score(b) || (b.lastAccessed || 0) - (a.lastAccessed || 0);
    });

  const list = document.getElementById("tabs");
  list.replaceChildren();
  if (!tabs.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.style.padding = "10px";
    li.textContent = t("shareNoTabs");
    list.append(li);
    update();
    return;
  }
  document.getElementById("allRow").hidden = tabs.length < 2;
  for (const tab of tabs) {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = String(tab.id);
    box.addEventListener("change", () => {
      if (box.checked) selected.add(tab.id);
      else selected.delete(tab.id);
      update();
    });
    const text = document.createElement("div");
    text.className = "t";
    const title = document.createElement("strong");
    title.textContent = tab.title || tab.url;
    if (tab.active && tab.windowId === focusedWin?.id) {
      const b = document.createElement("span");
      b.className = "badge";
      b.style.display = "inline";
      b.textContent = `· ${t("shareCurrent")}`;
      title.append(" ", b);
    }
    const url = document.createElement("span");
    url.textContent = tab.url;
    text.append(title, url);
    label.append(box, text);
    li.append(label);
    list.append(li);
  }
  // As before: the tab at the top (the one the user is looking at) is preselected.
  selected.add(tabs[0].id);
  update();
}

allBox.addEventListener("change", () => {
  selected.clear();
  if (allBox.checked) for (const tab of tabs) selected.add(tab.id);
  update();
});
shareBtn.addEventListener("click", () => {
  const tabIds = tabs.filter((tab) => selected.has(tab.id)).map((tab) => tab.id);
  if (tabIds.length) chrome.runtime.sendMessage({ type: "share_decision", id, tabIds });
});
document.getElementById("deny").addEventListener("click", () => chrome.runtime.sendMessage({ type: "share_decision", id, tabIds: null }));

update();
render();
