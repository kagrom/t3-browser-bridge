# Contributing

Thanks for helping! Bug reports, ideas and pull requests are welcome. This is a spare-time project, so replies may take a few days.

## Reporting a bug

Open an [issue](https://github.com/kagrom/t3-browser-bridge/issues/new/choose) and include the extension version (popup header), your browser and its version, your OS, the agent you use in T3 Code, and the steps to reproduce. Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Development setup

Requirements: Node.js 20 or later, Chrome or Opera, macOS or Linux. There are no npm dependencies.

1. Fork and clone the repository, then follow the manual installation in [README.md](README.md).
2. After changing the extension, click "Reload" on the extension card in `chrome://extensions` (or `opera://extensions`).
3. After changing `mcp/server.mjs`, start a new thread in T3 Code, because a running agent keeps its MCP server process.

## Ground rules

- **No dependencies.** The project deliberately has no npm packages: the extension holds the `debugger` permission, and every dependency would be code that runs with it. Use Node's standard library.
- **No network.** The extension must not send anything to the network (`connect-src 'none'`), and nothing may add telemetry, remote code or a CDN.
- **Safety first.** Keep site approvals, tab groups, masking and the Stop button working. A new permission in `extension/manifest.json` needs a clear reason in the pull request.
- **UI texts** live in `scripts/build-locales.mjs` in English and Polish. Edit them there and run `npm run build:locales`; never edit `extension/_locales/*/messages.json` by hand.
- **Version** changes go to `extension/manifest.json` and `package.json` together, with an entry in [CHANGELOG.md](CHANGELOG.md).

## Tests

- `npm test` runs the unit and integration tests. They must pass on Linux and macOS (GitHub Actions checks every pull request).
- `npm run test:e2e` drives a real Chrome for Testing on a temporary profile. Run it locally when you change the extension, the host or the MCP server. Opera: `node test/e2e.mjs /Applications/Opera.app/Contents/MacOS/Opera`.

Add a test for every bug fix and new tool.

## Pull requests

Keep pull requests small and focused, describe what changed and why, and write commit messages in English in the imperative mood ("Add …", "Fix …"). By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
