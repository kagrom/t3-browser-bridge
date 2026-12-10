#!/usr/bin/env node
// Source of UI texts (EN, PL). Generates extension/_locales/*/messages.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const en = {
  extName: "T3 Chrome Bridge",
  extDescription: "Lets coding agents in T3 Code use this Chrome browser, with per-site approval.",
  commandStop: "Stop T3 Code agents in Chrome",
  stopButton: "Stop",
  indicatorLabel: "$1 is controlling this tab",
  popupConnected: "Connected to T3 Code agents",
  popupDisconnected: "Not connected. Run scripts/install.mjs and reload the extension.",
  popupPaused: "Agents are stopped.",
  popupResume: "Resume",
  popupStop: "Stop all agents",
  popupMode: "Site access",
  popupModeAsk: "Ask for each new site",
  popupModeAll: "Allow all sites (not recommended)",
  popupJs: "Allow javascript_tool (asks separately for each site)",
  popupAllowed: "Always allowed sites",
  popupNoSites: "No sites yet.",
  popupRemove: "Remove",
  popupBlocked: "Blocked sites (one pattern per line, * as wildcard)",
  popupSave: "Save",
  popupSaved: "Saved.",
  approveTitle: "Allow access to this site?",
  approveBody: "An agent in T3 Code ($1) wants to read and act on $2 in your Chrome, using your signed-in session.",
  approveBodyJs: "An agent in T3 Code ($1) wants to run JavaScript on $2 in your Chrome, using your signed-in session.",
  approveOnce: "Allow for this session",
  approveAlways: "Always allow on this site",
  approveDeny: "Deny",
  approveTimeout: "No answer within 2 minutes counts as Deny.",
  shareTitle: "Share a tab with the agent",
  shareBody: "An agent in T3 Code ($1) asks for access to one of your open tabs. The selected tab joins the agent's tab group, and the agent can read it and act on it.",
  shareReason: "Reason given by the agent: $1",
  shareButton: "Share selected tab",
  shareNoTabs: "No tabs to share.",
  shareCurrent: "current",
  popupShareHeading: "Share the current tab with an agent",
  popupShareUnsupported: "This page cannot be shared.",
  popupShareNoSessions: "No active agents. Ask an agent in T3 Code to work in Chrome, or to use a tab you have open.",
  popupShareTo: "Share with $1",
  popupShared: "Shared with $1.",
};

const pl = {
  extName: "T3 Chrome Bridge",
  extDescription: "Pozwala agentom w T3 Code korzystać z tej przeglądarki Chrome, za zgodą na każdą witrynę.",
  commandStop: "Zatrzymaj agentów T3 Code w Chrome",
  stopButton: "Zatrzymaj",
  indicatorLabel: "$1 steruje tą kartą",
  popupConnected: "Połączono z agentami T3 Code",
  popupDisconnected: "Brak połączenia. Uruchom scripts/install.mjs i przeładuj rozszerzenie.",
  popupPaused: "Agenci są zatrzymani.",
  popupResume: "Wznów",
  popupStop: "Zatrzymaj wszystkich agentów",
  popupMode: "Dostęp do witryn",
  popupModeAsk: "Pytaj przy każdej nowej witrynie",
  popupModeAll: "Zezwalaj na wszystkie witryny (niezalecane)",
  popupJs: "Zezwalaj na javascript_tool (osobna zgoda dla każdej witryny)",
  popupAllowed: "Witryny zawsze dozwolone",
  popupNoSites: "Brak witryn.",
  popupRemove: "Usuń",
  popupBlocked: "Witryny zablokowane (jeden wzorzec w wierszu, * jako symbol wieloznaczny)",
  popupSave: "Zapisz",
  popupSaved: "Zapisano.",
  approveTitle: "Zezwolić na dostęp do tej witryny?",
  approveBody: "Agent w T3 Code ($1) chce odczytywać witrynę $2 i wykonywać na niej działania w Twoim Chrome, w Twojej zalogowanej sesji.",
  approveBodyJs: "Agent w T3 Code ($1) chce uruchamiać JavaScript na witrynie $2 w Twoim Chrome, w Twojej zalogowanej sesji.",
  approveOnce: "Zezwól w tej sesji",
  approveAlways: "Zawsze zezwalaj na tej witrynie",
  approveDeny: "Odmów",
  approveTimeout: "Brak odpowiedzi w ciągu 2 minut oznacza odmowę.",
  shareTitle: "Udostępnij kartę agentowi",
  shareBody: "Agent w T3 Code ($1) prosi o dostęp do jednej z Twoich otwartych kart. Wybrana karta trafi do grupy kart agenta, a agent będzie mógł ją odczytywać i wykonywać na niej działania.",
  shareReason: "Powód podany przez agenta: $1",
  shareButton: "Udostępnij wybraną kartę",
  shareNoTabs: "Brak kart do udostępnienia.",
  shareCurrent: "bieżąca",
  popupShareHeading: "Udostępnij bieżącą kartę agentowi",
  popupShareUnsupported: "Tej strony nie można udostępnić.",
  popupShareNoSessions: "Brak aktywnych agentów. Poproś agenta w T3 Code o pracę w Chrome albo o dostęp do otwartej karty.",
  popupShareTo: "Udostępnij: $1",
  popupShared: "Udostępniono: $1.",
};

function toChrome(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const placeholders = {};
    const message = v.replace(/\$(\d)/g, (_, n) => {
      placeholders[`p${n}`] = { content: `$${n}` };
      return `$P${n}$`;
    });
    out[k] = { message, ...(Object.keys(placeholders).length ? { placeholders } : {}) };
  }
  return JSON.stringify(out, null, 2) + "\n";
}

for (const [lang, obj] of [["en", en], ["pl", pl]]) {
  const dir = path.join(ROOT, "extension", "_locales", lang);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "messages.json"), toChrome(obj));
}
if (Object.keys(en).join() !== Object.keys(pl).join()) throw new Error("EN and PL keys differ");
console.log("locales written");
