const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);

const q = new URLSearchParams(location.search);
const id = q.get("id");
const host = q.get("host") || "";
const client = q.get("client") || "agent";
document.getElementById("host").textContent = host;
document.getElementById("body").textContent = t(q.get("kind") === "js" ? "approveBodyJs" : "approveBody", [client, host]);

function decide(decision) {
  chrome.runtime.sendMessage({ type: "approval_decision", id, decision });
}
document.getElementById("once").addEventListener("click", () => decide("once"));
document.getElementById("always").addEventListener("click", () => decide("always"));
document.getElementById("deny").addEventListener("click", () => decide("deny"));
document.getElementById("deny").focus();
