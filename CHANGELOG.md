# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/). The version is the one in `extension/manifest.json` and `package.json`.

## [0.4.0] - 2026-12-14

First public release.

### Added
- "JavaScript without asking" option in the "Allow all sites" mode: `javascript_tool` runs on every site without a per-site prompt (blocked sites still apply, off by default).
- Support link in the extension popup.
- Copy-paste install prompt for AI agents in the README.
- MIT license, security policy, English README (Polish in `README.pl.md`).
- Tests for the installer, site rules, key chords and the repository itself; GitHub Actions runs `npm test` on Linux and macOS with Node 20 and 22.

### Changed
- The repository is now `t3-browser-bridge` (formerly `t3-chrome-bridge`), matching the product name; GitHub redirects the old address. The MCP server name, native host name and `~/.t3-chrome-bridge` directory are unchanged.
- The installer derives the extension ID from the public key in `extension/manifest.json`. It no longer creates a private key or rewrites the tracked manifest, so every installation gets the same ID and `git pull` does not conflict. Existing installations keep their ID.
- `javascript_tool` no longer runs on empty tabs (`about:blank`, new tab page) outside full access, so it cannot get around the approval of the next site.
- With full access on, tabs on blocked sites are no longer listed by `tabs_context_mcp` or closed by `tabs_close_mcp`, and no script (not even the page indicator) is injected into a blocked page.
- `install.mjs --print-mcp` prints the setup for all four agents and stops with a clear message when no browser is found; `--uninstall` also removes the generated launcher.
- The MCP server reports the version from `package.json`, logs a malformed `config.json` instead of ignoring it silently, and keeps `bridge.log` under about 2 MB.

### Fixed
- `file_upload` refused key files only when the path was spelled in lowercase: on macOS `~/.SSH/config` got through. Paths are now resolved to their on-disk spelling and compared case-insensitively.
- A trailing dot (`https://bank.com./`) got around the blocked sites list and site approvals.
- A blocked pattern such as `*.bank.com` now also blocks `bank.com` itself, and a host pattern no longer matches the path of another site (`evil.org/a.bank.com`).
- Tools now check the address a tab is loading (`pendingUrl`), not only the old one, so a page that is still loading cannot skip approval or the blocked list. `tabs_create_mcp` checks where a redirect ended, as `navigate` does.
- Polish letters and emoji split between two socket reads were corrupted (U+FFFD).
- A broken connection could delete the socket of a healthy browser host, so new agent sessions could not connect until the extension was reloaded.
- `tabs_create_mcp` waited 30 s on pages that loaded instantly, and `navigate` back or forward waited 30 s when there was no history; both now return at once.
- Parallel tool calls on one tab no longer fail on a double debugger attach, and a malformed message no longer crashes the MCP server.
- `find` now also searches open shadow DOM, like `read_page`.
- Opening a tab failed with "No current window" when the browser ran without any window (common on macOS); the extension now opens a window in the background.
- Only the extension's own pages can answer approval prompts and use the popup commands.

## [0.3.1] - 2026-12-13

### Changed
- Renamed to T3 Browser Bridge (formerly T3 Chrome Bridge). Technical identifiers are unchanged, so existing installations keep working.

### Fixed
- An approval prompt that nobody answered, that was closed or that could not be opened is no longer reported to the agent as an explicit refusal; each case gets its own message.

## [0.3.0] - 2026-12-12

### Added
- Opera support and several browsers at once: each browser runs its own host, a session works in one of them, and `list_browsers` and `switch_browser` let the agent change it at the user's request.

## [0.2.0] - 2026-12-12

### Added
- `request_user_tab`: the agent asks for tabs the user already has open; the user picks one or several in a tab picker.
- `file_upload`: uploading local files to pages through a file input, an upload button or a drop zone.
- Session names taken from the T3 thread title, a redesigned popup with Sessions and Access tabs, and the full access mode.

## [0.1.0] - 2026-12-10

### Added
- First version: Chrome extension, native messaging host and MCP server that let agents in T3 Code control the user's real Chrome.

[0.4.0]: https://github.com/kagrom/t3-browser-bridge/releases/tag/v0.4.0
