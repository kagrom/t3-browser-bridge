// Key chords for the computer tool (extension/keys.js): which CDP key events
// are sent for "Enter", "cmd+a", "shift+Tab" and key sequences.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pressKeys } from "../extension/keys.js";

async function events(text) {
  const sent = [];
  await pressKeys(async (method, params) => sent.push({ method, ...params }), text);
  return sent;
}

test("a single key is pressed and released with its text", async () => {
  const e = await events("Enter");
  assert.deepEqual(
    e.map((x) => [x.method, x.type, x.key, x.text]),
    [
      ["Input.dispatchKeyEvent", "keyDown", "Enter", "\r"],
      ["Input.dispatchKeyEvent", "keyUp", "Enter", undefined],
    ],
  );
});

test("a sequence of keys is pressed in order", async () => {
  const e = await events("  ArrowDown ArrowDown   Enter ");
  assert.deepEqual(
    e.filter((x) => x.type !== "keyUp").map((x) => x.key),
    ["ArrowDown", "ArrowDown", "Enter"],
  );
  assert.equal(e.length, 6);
});

test("modifiers wrap the main key and set the modifier mask", async () => {
  const e = await events("shift+Tab");
  assert.deepEqual(
    e.map((x) => [x.type, x.key, x.modifiers]),
    [
      ["rawKeyDown", "Shift", 8],
      ["rawKeyDown", "Tab", 8],
      ["keyUp", "Tab", 8],
      ["keyUp", "Shift", 0],
    ],
  );
});

test("cmd/ctrl shortcuts send editor commands and no text", async () => {
  const selectAll = await events("cmd+a");
  const down = selectAll.find((x) => x.key === "a");
  assert.equal(down.type, "rawKeyDown");
  assert.equal(down.text, undefined);
  assert.deepEqual(down.commands, ["selectAll"]);
  assert.equal(down.modifiers, 4);

  const redo = (await events("cmd+shift+z")).find((x) => x.key === "z" && x.type !== "keyUp");
  assert.deepEqual(redo.commands, ["redo"]);

  const copy = (await events("ctrl+c")).find((x) => x.key === "c" && x.type !== "keyUp");
  assert.deepEqual(copy.commands, ["copy"]);
  assert.equal(copy.modifiers, 2);
});

test("letters, digits and shifted letters get codes and text", async () => {
  const [a] = await events("a");
  assert.deepEqual([a.code, a.windowsVirtualKeyCode, a.text], ["KeyA", 65, "a"]);
  const [seven] = await events("7");
  assert.deepEqual([seven.code, seven.windowsVirtualKeyCode], ["Digit7", 55]);
  const upper = (await events("shift+a")).find((x) => x.key === "a" && x.type === "keyDown");
  assert.equal(upper.text, "A");
  const [f5] = await events("F5");
  assert.deepEqual([f5.key, f5.windowsVirtualKeyCode], ["F5", 116]);
});

test("unknown keys and modifiers are rejected with a clear message", async () => {
  await assert.rejects(events("Fooo"), /Unknown key "Fooo"/);
  await assert.rejects(events("hyper+a"), /Unknown modifier "hyper"/);
});
