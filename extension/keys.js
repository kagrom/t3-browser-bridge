// Key chords for Input.dispatchKeyEvent, e.g. "Enter", "cmd+a", "shift+Tab",
// "ArrowDown ArrowDown Enter" (space-separated sequence).
const NAMED = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

const MODS = {
  alt: { bit: 1, key: "Alt", code: "AltLeft", keyCode: 18 },
  option: { bit: 1, key: "Alt", code: "AltLeft", keyCode: 18 },
  ctrl: { bit: 2, key: "Control", code: "ControlLeft", keyCode: 17 },
  control: { bit: 2, key: "Control", code: "ControlLeft", keyCode: 17 },
  cmd: { bit: 4, key: "Meta", code: "MetaLeft", keyCode: 91 },
  meta: { bit: 4, key: "Meta", code: "MetaLeft", keyCode: 91 },
  command: { bit: 4, key: "Meta", code: "MetaLeft", keyCode: 91 },
  shift: { bit: 8, key: "Shift", code: "ShiftLeft", keyCode: 16 },
};

// On macOS, editing shortcuts need explicit editor commands under CDP.
const COMMANDS = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo" };

function describe(name) {
  const lower = name.toLowerCase();
  if (NAMED[lower]) return NAMED[lower];
  if (name.length === 1) {
    const upper = name.toUpperCase();
    const isLetter = /[a-z]/i.test(name);
    const isDigit = /[0-9]/.test(name);
    return {
      key: name,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${name}` : undefined,
      keyCode: isLetter || isDigit ? upper.charCodeAt(0) : undefined,
      text: name,
    };
  }
  throw new Error(`Unknown key "${name}".`);
}

async function chord(send, spec) {
  const parts = spec.split("+").filter(Boolean);
  const mainName = parts.pop();
  const mods = parts.map((p) => {
    const m = MODS[p.toLowerCase()];
    if (!m) throw new Error(`Unknown modifier "${p}".`);
    return m;
  });
  const mask = mods.reduce((a, m) => a | m.bit, 0);
  const main = describe(mainName);
  for (const m of mods) await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: mask });
  const withText = main.text && !(mask & (2 | 4));
  const base = { key: main.key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers: mask };
  const commands = mask & 4 || mask & 2 ? COMMANDS[main.key.toLowerCase()] : undefined;
  await send("Input.dispatchKeyEvent", {
    type: withText ? "keyDown" : "rawKeyDown",
    ...base,
    ...(withText ? { text: mask & 8 ? main.text.toUpperCase() : main.text } : {}),
    ...(commands ? { commands: [mask & 8 && commands === "undo" ? "redo" : commands] } : {}),
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  for (const m of mods.reverse()) await send("Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: 0 });
}

export async function pressKeys(send, text) {
  for (const spec of text.trim().split(/\s+/)) await chord(send, spec);
}
