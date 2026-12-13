# Security policy

T3 Browser Bridge controls a real browser with the user's sign-ins, so security reports are taken seriously.

## Supported versions

Only the latest version on the `main` branch receives fixes.

## Reporting a vulnerability

Please **do not open a public issue** for a vulnerability. Report it privately through GitHub: on the repository page open **Security → Report a vulnerability** ([direct link](https://github.com/kagrom/t3-chrome-bridge/security/advisories/new)).

Include, if you can:

- the version (`extension/manifest.json`) and the browser with its version;
- the steps to reproduce and what an attacker gains;
- whether the issue needs a malicious web page, a malicious local process or a malicious agent.

This is a spare-time project, so there is no guaranteed response time. I will confirm the report as soon as I can, keep you informed about the fix and credit you in the advisory unless you prefer otherwise.

## Scope

In scope, for example:

- a web page reading data from, or controlling, tabs outside the agent's tab group;
- bypassing site approval, the blocked sites list, field masking, the key file check in `file_upload` or the "Stop" button;
- another local user reaching the Unix socket in `~/.t3-chrome-bridge`;
- the extension or the host sending data to the network.

Out of scope:

- actions the user allowed in "Full access" mode, which turns off most safeguards by design;
- an agent doing what the user asked it to do on an approved site;
- prompt injection that an agent follows despite the server instructions, unless the bridge itself makes it possible to bypass an approval.
