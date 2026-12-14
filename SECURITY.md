# Security policy

T3 Browser Bridge controls a real browser with the user's sign-ins, so security reports are taken seriously.

## Supported versions

Only the latest version on the `main` branch receives fixes.

## Reporting a vulnerability

Please **do not open a public issue** for a vulnerability. Report it privately through GitHub: on the repository page open **Security → Report a vulnerability** ([direct link](https://github.com/kagrom/t3-browser-bridge/security/advisories/new)).

Include, if you can:

- the version (`extension/manifest.json`) and the browser with its version;
- the steps to reproduce and what an attacker gains;
- whether the issue needs a malicious web page, a malicious agent or another local user.

This is a spare-time project, so there is no guaranteed response time. I will confirm the report as soon as I can, keep you informed about the fix and credit you in the advisory unless you prefer otherwise.

## Threat model

The bridge protects the user from **websites** and from **agents doing more than the user approved**. It is not a boundary between programs running as the same user.

- The MCP server talks to the browser through a Unix socket in `~/.t3-chrome-bridge`. The directory is private (0700) and checked before use, so **other users** of the computer cannot reach it.
- **Any program running under your own user account can connect to that socket** and send tool calls, just like an agent can. Those calls still go through the extension's safeguards (site approval, blocked sites, tab groups, masking, the Stop button), but a program that already runs as you can also read your files and browser profile directly. Keep untrusted software off your account; the bridge does not try to defend against it.
- Web pages cannot reach the extension: it has no `externally_connectable` entry and accepts commands only from its own native host and its own pages (the indicator shown on controlled pages can only press Stop).
- Page content is untrusted. Agents are told to treat it as data, but an agent can still be misled by text on a page (prompt injection). Site approval and the blocked sites list limit where such an agent can go.

## Scope

In scope, for example:

- a web page reading data from, or controlling, tabs outside the agent's tab group;
- bypassing site approval, the blocked sites list, field masking, the key file check in `file_upload` or the "Stop" button;
- another local user reaching the Unix socket in `~/.t3-chrome-bridge`;
- the extension or the host sending data to the network.

Out of scope:

- actions the user allowed in "Full access" mode, which turns off most safeguards by design;
- an agent doing what the user asked it to do on an approved site;
- prompt injection that an agent follows despite the server instructions, unless the bridge itself makes it possible to bypass an approval;
- programs running as the same OS user connecting to the bridge socket (see the threat model above).
