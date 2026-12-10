// Tab picker for request_user_tab: the user chooses one of their open tabs.
const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);

const q = new URLSearchParams(location.search);
const id = q.get("id");
document.getElementById("body").textContent = t("shareBody", [q.get("client") || "agent"]);
if (q.get("reason")) {
  const r = document.getElementById("reason");
  r.textContent = t("shareReason", [q.get("reason")]);
  r.hidden = false;
}

const shareBtn = document.getElementById("share");
let selected = null;

async function render() {
  const self = await chrome.windows.getCurrent();
  const all = await chrome.tabs.query({});
  // The tab the user was looking at: active tab of the last focused normal window.
  const normal = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter((w) => w.id !== self.id);
  const focusedWin = normal.find((w) => w.focused) || normal[0];
  const tabs = all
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
    return;
  }
  tabs.forEach((tab, i) => {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "tab";
    radio.value = String(tab.id);
    radio.addEventListener("change", () => {
      selected = tab.id;
      shareBtn.disabled = false;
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
    label.append(radio, text);
    li.append(label);
    list.append(li);
    if (i === 0) {
      radio.checked = true;
      selected = tab.id;
      shareBtn.disabled = false;
    }
  });
}

shareBtn.addEventListener("click", () => {
  if (selected !== null) chrome.runtime.sendMessage({ type: "share_decision", id, tabId: selected });
});
document.getElementById("deny").addEventListener("click", () => chrome.runtime.sendMessage({ type: "share_decision", id, tabId: null }));

render();
