#!/usr/bin/env node
// Source of UI texts (EN, PL). Generates extension/_locales/*/messages.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// A literal dollar sign must be written as $$ (chrome.i18n syntax).
const en = {
  extName: "T3 Browser Bridge",
  extDescription: "Lets coding agents in T3 Code use this browser, with per-site approval.",
  commandStop: "Stop T3 Code agents in this browser",
  stopButton: "Stop",
  indicatorLabel: "$1 is controlling this tab",
  popupConnected: "Connected to T3 Code",
  popupDisconnected: "Not connected to T3 Code",
  popupDisconnectedDetail: "Run scripts/install.mjs and reload the extension.",
  popupPaused: "Control is paused",
  popupPausedDetail: "Agents cannot use this browser until you resume.",
  popupResume: "Resume control",
  popupStop: "Stop agents",
  popupMode: "Access level",
  popupModeAsk: "Ask for each new site",
  popupModeAskHint: "Recommended. You approve each site the first time an agent opens it.",
  popupModeAll: "Allow all sites",
  popupModeAllHint: "No site prompts. Blocked sites still apply; JavaScript asks for each site unless you turn that off below.",
  popupModeFull: "Full access",
  popupModeFullHint: "No prompts, every open tab, JavaScript and unmasked fields.",
  popupFullWarning: "Agents can read and control every open tab, run JavaScript on any site, see passwords and card numbers on pages, and upload any local file, including keys. Blocked sites and the Stop button still apply. Use only with agents you trust.",
  popupJs: "Allow agents to run JavaScript (approval per site)",
  popupJsNoPrompt: "Run JavaScript without asking, on every site except blocked ones",
  popupAllowed: "Permanently allowed sites",
  popupNoSites: "No permanently allowed sites yet.",
  popupSiteJs: "JavaScript",
  popupRemove: "Remove",
  popupBlocked: "Blocked sites",
  popupBlockedHelp: "One pattern per line. An asterisk matches any text, e.g. *.bank.com.",
  popupBlockedPlaceholder: "*.bank.com\nmail.example.com",
  popupSave: "Save",
  popupSaved: "Saved.",
  popupSupport: "Top up my token tank $$",
  popupSupportHint: "This extension is free. If it helps you, you can top up my tokens via GitHub Sponsors.",
  approveTitle: "Allow access to this site?",
  approveBody: "An agent in T3 Code ($1) wants to read and act on $2 in your browser, using your signed-in session.",
  approveBodyJs: "An agent in T3 Code ($1) wants to run JavaScript on $2 in your browser, using your signed-in session.",
  approveOnce: "Allow for this session",
  approveAlways: "Always allow on this site",
  approveDeny: "Deny",
  approveTimeout: "No answer within 2 minutes counts as Deny.",
  shareTitle: "Share a tab with the agent",
  shareBody: "An agent in T3 Code ($1) asks for access to your open tabs. The selected tabs join the agent's tab group, and the agent can read them and act on them.",
  shareReason: "Reason given by the agent: $1",
  shareButton: "Share selected ($1)",
  shareSelectAll: "Select all",
  shareMultiWindow: "Tabs from other windows will be moved to the window with the agent's group.",
  shareNoTabs: "No tabs to share.",
  shareCurrent: "current",
  popupShareHeading: "Current tab",
  popupShareUnsupported: "This page cannot be shared.",
  popupShareNoSessions: "No agent is working in this browser right now. Once one starts, you can share this tab with it here.",
  popupShareTo: "Share this tab",
  popupShared: "Shared with $1.",
  popupTabSessions: "Sessions",
  popupTabAccess: "Access",
  popupSessionsHeading: "Agent sessions",
  popupSessionsCount: "Active sessions: $1",
  popupTabsNone: "no tabs",
  popupTabsOne: "1 tab",
  popupTabsFew: "$1 tabs",
  popupTabsMany: "$1 tabs",
  popupInGroup: "This tab belongs to $1.",
  popupRename: "Rename session",
  popupRenameHint: "Press Enter to save. Leave empty to use the T3 thread title.",
  popupRenameHintNoTitle: "Press Enter to save. Leave empty to use the default name.",
  popupShowTabs: "Show tabs",
  popupRelease: "Release tabs",
  popupReleaseHint: "The tabs leave the agent's group and return to you. The agent continues in a new tab.",
  popupReleased: "Tabs of $1 released.",
  popupError: "Failed: $1",
};

const pl = {
  extName: "T3 Browser Bridge",
  extDescription: "Pozwala agentom w T3 Code korzystać z tej przeglądarki, za zgodą na każdą witrynę.",
  commandStop: "Zatrzymaj agentów T3 Code w tej przeglądarce",
  stopButton: "Zatrzymaj",
  indicatorLabel: "$1 steruje tą kartą",
  popupConnected: "Połączono z T3 Code",
  popupDisconnected: "Brak połączenia z T3 Code",
  popupDisconnectedDetail: "Uruchom scripts/install.mjs i przeładuj rozszerzenie.",
  popupPaused: "Sterowanie wstrzymane",
  popupPausedDetail: "Agenci nie mają dostępu do tej przeglądarki, dopóki go nie wznowisz.",
  popupResume: "Wznów sterowanie",
  popupStop: "Zatrzymaj agentów",
  popupMode: "Poziom dostępu",
  popupModeAsk: "Pytaj o każdą nową witrynę",
  popupModeAskHint: "Zalecane. Zatwierdzasz witrynę, gdy agent otwiera ją pierwszy raz.",
  popupModeAll: "Zezwalaj na wszystkie witryny",
  popupModeAllHint: "Bez pytań o witryny. Blokady nadal działają; JavaScript pyta o każdą witrynę, chyba że wyłączysz to niżej.",
  popupModeFull: "Pełny dostęp",
  popupModeFullHint: "Bez pytań, wszystkie otwarte karty, JavaScript i odsłonięte pola.",
  popupFullWarning: "Agenci mogą odczytywać każdą otwartą kartę i sterować nią, uruchamiać JavaScript na każdej witrynie, widzieć hasła i numery kart na stronach oraz wysyłać dowolne pliki z dysku, także klucze. Lista zablokowanych witryn i przycisk „Zatrzymaj” nadal działają. Włączaj tylko dla agentów, którym ufasz.",
  popupJs: "Agent może uruchamiać JavaScript (zgoda dla każdej witryny)",
  popupJsNoPrompt: "JavaScript bez pytań, na każdej witrynie poza zablokowanymi",
  popupAllowed: "Witryny dozwolone na stałe",
  popupNoSites: "Nie ma jeszcze witryn dozwolonych na stałe.",
  popupSiteJs: "JavaScript",
  popupRemove: "Usuń",
  popupBlocked: "Witryny zablokowane",
  popupBlockedHelp: "Jeden wzorzec w wierszu. Gwiazdka zastępuje dowolny ciąg znaków, np. *.bank.pl.",
  popupBlockedPlaceholder: "*.bank.pl\nmail.example.com",
  popupSave: "Zapisz",
  popupSaved: "Zapisano.",
  popupSupport: "Dolej tokenów do baku $$",
  popupSupportHint: "Wtyczka jest darmowa. Jeśli Ci pomaga, możesz dolać tokenów do baku przez GitHub Sponsors.",
  approveTitle: "Zezwolić na dostęp do tej witryny?",
  approveBody: "Agent w T3 Code ($1) chce odczytywać witrynę $2 i wykonywać na niej działania w Twojej przeglądarce, w Twojej zalogowanej sesji.",
  approveBodyJs: "Agent w T3 Code ($1) chce uruchamiać JavaScript na witrynie $2 w Twojej przeglądarce, w Twojej zalogowanej sesji.",
  approveOnce: "Zezwól w tej sesji",
  approveAlways: "Zawsze zezwalaj na tej witrynie",
  approveDeny: "Odmów",
  approveTimeout: "Brak odpowiedzi w ciągu 2 minut oznacza odmowę.",
  shareTitle: "Udostępnij kartę agentowi",
  shareBody: "Agent w T3 Code ($1) prosi o dostęp do Twoich otwartych kart. Zaznaczone karty trafią do grupy kart agenta, a agent będzie mógł je odczytywać i wykonywać na nich działania.",
  shareReason: "Powód podany przez agenta: $1",
  shareButton: "Udostępnij zaznaczone ($1)",
  shareSelectAll: "Zaznacz wszystkie",
  shareMultiWindow: "Karty z innych okien zostaną przeniesione do okna z grupą agenta.",
  shareNoTabs: "Brak kart do udostępnienia.",
  shareCurrent: "bieżąca",
  popupShareHeading: "Bieżąca karta",
  popupShareUnsupported: "Tej strony nie można udostępnić.",
  popupShareNoSessions: "Żaden agent nie pracuje teraz w tej przeglądarce. Gdy agent zacznie pracę, udostępnisz mu tę kartę tutaj.",
  popupShareTo: "Udostępnij tę kartę",
  popupShared: "Udostępniono: $1.",
  popupTabSessions: "Sesje",
  popupTabAccess: "Dostęp",
  popupSessionsHeading: "Sesje agentów",
  popupSessionsCount: "Aktywne sesje: $1",
  popupTabsNone: "bez kart",
  popupTabsOne: "1 karta",
  popupTabsFew: "$1 karty",
  popupTabsMany: "$1 kart",
  popupInGroup: "Ta karta należy do sesji $1.",
  popupRename: "Zmień nazwę sesji",
  popupRenameHint: "Enter zapisuje. Puste pole przywraca tytuł wątku z T3.",
  popupRenameHintNoTitle: "Enter zapisuje. Puste pole przywraca nazwę domyślną.",
  popupShowTabs: "Pokaż karty",
  popupRelease: "Odłącz karty",
  popupReleaseHint: "Karty wychodzą z grupy agenta i wracają do Ciebie. Agent kontynuuje w nowej karcie.",
  popupReleased: "Odłączono karty sesji $1.",
  popupError: "Nie udało się: $1",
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
