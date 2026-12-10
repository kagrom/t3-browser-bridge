// Content script (top frame). Shows a coloured frame and a "Stop" button
// while a T3 Code agent is controlling this tab, so the user always sees it
// and can stop it with one click.
(() => {
  if (window.__t3BridgeIndicator) return;
  let host = null;
  let hideTimer = null;

  function show(label) {
    clearTimeout(hideTimer);
    if (!host) {
      host = document.createElement("t3-bridge-indicator");
      const root = host.attachShadow({ mode: "closed" });
      root.innerHTML = `
        <style>
          .frame { position: fixed; inset: 0; pointer-events: none; z-index: 2147483646;
                   box-shadow: inset 0 0 0 3px #7c5cff, inset 0 0 24px rgba(124,92,255,.45); }
          .bar { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
                 z-index: 2147483647; display: flex; gap: 10px; align-items: center;
                 font: 13px/1.2 -apple-system, system-ui, sans-serif; color: #fff;
                 background: #1e1b2e; border-radius: 999px; padding: 6px 6px 6px 14px;
                 box-shadow: 0 4px 16px rgba(0,0,0,.3); }
          button { all: unset; cursor: pointer; background: #e5484d; color: #fff;
                   border-radius: 999px; padding: 5px 12px; font-weight: 600; }
          button:focus-visible { outline: 2px solid #fff; }
        </style>
        <div class="frame"></div>
        <div class="bar"><span class="label"></span><button type="button"></button></div>`;
      root.querySelector(".label").textContent = label;
      root.querySelector("button").textContent = chrome.i18n.getMessage("stopButton") || "Stop";
      root.querySelector("button").addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "user_stop" });
        hide();
      });
      host.__label = root.querySelector(".label");
      document.documentElement.appendChild(host);
    } else {
      host.__label.textContent = label;
    }
  }

  function hide() {
    host?.remove();
    host = null;
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "indicator_show") show(msg.label || "T3 Code");
    if (msg?.type === "indicator_hide") hideTimer = setTimeout(hide, msg.delayMs ?? 0);
  });

  window.__t3BridgeIndicator = true;
})();
