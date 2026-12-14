// Site rules of the extension (extension/settings.js): host parsing, neutral
// pages and the blocked sites list. Pure functions, no browser needed.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// settings.js registers chrome.* listeners when loaded; a stub is enough here.
const listener = { addListener() {} };
globalThis.chrome = { runtime: { onMessage: listener }, storage: { onChanged: listener } };
const { settings, hostOf, isBlocked, isNeutralUrl } = await import("../extension/settings.js");

beforeEach(() => {
  settings.blockedPatterns = [];
});

test("hostOf returns the host of http(s) pages only", () => {
  assert.equal(hostOf("https://www.example.com/path?q=1"), "www.example.com");
  assert.equal(hostOf("http://localhost:3000/"), "localhost");
  assert.equal(hostOf("https://user:pass@bank.com/"), "bank.com");
  for (const url of ["chrome://extensions", "file:///etc/passwd", "about:blank", "javascript:alert(1)", "not a url", ""]) {
    assert.equal(hostOf(url), null, url);
  }
});

test("neutral pages need no approval, real sites do", () => {
  for (const url of ["", undefined, "about:blank", "chrome://newtab/", "chrome-search://local-ntp/local-ntp.html"]) {
    assert.equal(isNeutralUrl(url), true, String(url));
  }
  for (const url of ["https://example.com", "chrome://extensions", "file:///tmp/x.html", "about:blank#x"]) {
    assert.equal(isNeutralUrl(url), false, url);
  }
});

test("a wildcard pattern blocks subdomains and the domain itself", () => {
  settings.blockedPatterns = ["*.bank.com"];
  assert.equal(isBlocked("https://www.bank.com/login"), true);
  assert.equal(isBlocked("https://a.b.bank.com/"), true);
  assert.equal(isBlocked("https://bank.com/"), true);
  assert.equal(isBlocked("https://WWW.BANK.COM/"), true, "case-insensitive");
});

test("a pattern does not block look-alike hosts", () => {
  settings.blockedPatterns = ["*.bank.com", "mail.example.com"];
  for (const url of ["https://bank.com.evil.org/", "https://mybank.com/", "https://evil.org/bank.com", "https://evilmail.example.com/", "https://mail.example.com.evil.org/"]) {
    assert.equal(isBlocked(url), false, url);
  }
  assert.equal(isBlocked("https://mail.example.com/inbox"), true);
  assert.equal(isBlocked("https://user@mail.example.com/"), true, "user info does not hide the host");
});

test("a pattern with a path blocks only that part of the site", () => {
  settings.blockedPatterns = ["example.com/admin*"];
  assert.equal(isBlocked("https://example.com/admin"), true);
  assert.equal(isBlocked("https://example.com/admin/users?id=1"), true);
  assert.equal(isBlocked("https://example.com/public"), false);
  assert.equal(isBlocked("https://example.com/"), false);
});

test("blank lines and special characters in patterns are safe", () => {
  settings.blockedPatterns = ["", "   ", "a+b.com", "x(y|z).org"];
  assert.equal(isBlocked("https://example.com/"), false, "blank patterns block nothing");
  assert.equal(isBlocked("https://aab.com/"), false, "+ is not a regular expression");
  assert.equal(isBlocked("https://xy.org/"), false, "( | ) are not a regular expression");
  assert.equal(isBlocked("not a url"), false);
});
