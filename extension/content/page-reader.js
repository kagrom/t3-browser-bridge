// Content script, injected on demand into the main frame. Builds a compact accessibility
// tree with stable element references (ref_1, ref_2...) that the agent can
// pass back to click, type or fill forms. Elements are held through WeakRef,
// so references never keep detached DOM alive.
(() => {
  if (window.__t3BridgeReader) return;

  const refs = new Map(); // refId -> WeakRef<Element>
  const ids = new WeakMap(); // Element -> refId
  let counter = 0;

  function refFor(el) {
    let id = ids.get(el);
    if (!id) {
      id = `ref_${++counter}`;
      ids.set(el, id);
      refs.set(id, new WeakRef(el));
    }
    return id;
  }

  function resolve(refId) {
    const el = refs.get(refId)?.deref();
    if (!el || !el.isConnected) {
      refs.delete(refId);
      return null;
    }
    return el;
  }

  const INTERACTIVE_TAGS = new Set(["a", "button", "input", "select", "textarea", "summary", "details", "option"]);
  const LANDMARK_TAGS = {
    header: "banner", nav: "navigation", main: "main", footer: "contentinfo",
    aside: "complementary", form: "form", dialog: "dialog", table: "table",
    h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
    ul: "list", ol: "list", li: "listitem", img: "img", label: "label",
  };
  const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "path", "meta", "link", "head"]);

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(" ")[0];
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(t)) return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    if (tag === "textarea") return "textbox";
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "option") return "option";
    return LANDMARK_TAGS[tag] || "generic";
  }

  function textOf(el, max = 100) {
    return (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, max);
  }

  function nameOf(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const t = labelledby
        .split(/\s+/)
        .map((id) => el.ownerDocument.getElementById(id))
        .filter(Boolean)
        .map((n) => textOf(n))
        .join(" ");
      if (t) return t;
    }
    const tag = el.tagName.toLowerCase();
    if (["input", "textarea", "select"].includes(tag)) {
      if (el.id) {
        const lbl = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) return textOf(lbl);
      }
      const wrap = el.closest("label");
      if (wrap) return textOf(wrap);
      return el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "";
    }
    if (tag === "img") return el.getAttribute("alt") || "";
    const title = el.getAttribute("title");
    if (title) return title;
    if (INTERACTIVE_TAGS.has(tag) || /^h[1-6]$/.test(tag) || el.getAttribute("role")) return textOf(el);
    return "";
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && st.opacity !== "0";
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (INTERACTIVE_TAGS.has(tag)) return true;
    if (el.hasAttribute("onclick") || el.getAttribute("contenteditable") === "true") return true;
    const role = el.getAttribute("role");
    if (role && /button|link|checkbox|radio|tab|menuitem|option|switch|textbox|combobox|slider/.test(role)) return true;
    const ti = el.getAttribute("tabindex");
    return ti !== null && ti !== "-1";
  }

  function relevant(el, filter) {
    if (filter === "interactive") return isInteractive(el);
    const role = roleOf(el);
    return isInteractive(el) || role !== "generic" || !!el.getAttribute("aria-label");
  }

  // Values the agent never sees: passwords, one-time codes, card data.
  const SENSITIVE_AUTOCOMPLETE = /cc-|one-time-code|current-password|new-password|csc|card/i;
  function isSensitive(el) {
    const t = (el.getAttribute("type") || "").toLowerCase();
    if (t === "password" || t === "hidden") return true;
    if (SENSITIVE_AUTOCOMPLETE.test(el.getAttribute("autocomplete") || "")) return true;
    const sec = getComputedStyle(el).getPropertyValue("-webkit-text-security");
    return !!sec && sec !== "none";
  }

  // reveal: full access is on, so sensitive values are shown as they are.
  function stateOf(el, reveal = false) {
    const parts = [];
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const t = (el.getAttribute("type") || "").toLowerCase();
      if (t) parts.push(`type=${t}`);
      if (t === "checkbox" || t === "radio") parts.push(el.checked ? "checked" : "unchecked");
      else if (el.value && !reveal && isSensitive(el)) parts.push("[value redacted]");
      else if (el.value) parts.push(`value="${String(el.value).slice(0, 80)}"`);
    }
    if (el.disabled || el.getAttribute("aria-disabled") === "true") parts.push("disabled");
    const exp = el.getAttribute("aria-expanded");
    if (exp) parts.push(exp === "true" ? "expanded" : "collapsed");
    if (tag === "a" && el.getAttribute("href")) {
      const href = el.getAttribute("href");
      if (!href.startsWith("javascript:")) parts.push(`href="${href.slice(0, 120)}"`);
    }
    if (/^h[1-6]$/.test(tag)) parts.push(`level=${tag[1]}`);
    return parts.join(" ");
  }

  function buildTree({ filter = "all", maxDepth = 15, rootRef, maxChars = 50000, viewportOnly = false, reveal = false } = {}) {
    const lines = [];
    let chars = 0;
    let truncated = false;
    const root = rootRef ? resolve(rootRef) : document.body;
    if (!root) return { error: `Element ${rootRef} not found. Read the page again.` };

    function walk(el, depth) {
      if (truncated || depth > maxDepth) return;
      const tag = el.tagName?.toLowerCase();
      if (!tag || SKIP_TAGS.has(tag)) return;
      if (el.getAttribute("aria-hidden") === "true") return;
      if (!isVisible(el) && tag !== "option") return;
      const take = relevant(el, filter) && (!viewportOnly || inViewport(el));
      let nextDepth = depth;
      if (take) {
        const name = nameOf(el).replace(/"/g, "'");
        const state = stateOf(el, reveal);
        const line = `${"  ".repeat(depth)}${roleOf(el)}${name ? ` "${name}"` : ""} [${refFor(el)}]${state ? " " + state : ""}`;
        chars += line.length + 1;
        if (chars > maxChars) {
          truncated = true;
          return;
        }
        lines.push(line);
        nextDepth = depth + 1;
      }
      for (const child of el.children) walk(child, nextDepth);
      if (el.shadowRoot) for (const child of el.shadowRoot.children) walk(child, nextDepth);
    }
    walk(root, 0);
    return {
      url: location.href,
      title: document.title,
      viewport: { width: innerWidth, height: innerHeight, scrollY: Math.round(scrollY), pageHeight: document.documentElement.scrollHeight },
      tree: lines.join("\n"),
      truncated,
    };
  }

  function find(query, limit = 20, reveal = false) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    // Same reach as the tree: the document and open shadow roots.
    const all = [];
    const collect = (root) => {
      for (const el of root.querySelectorAll("*")) {
        all.push(el);
        if (el.shadowRoot) collect(el.shadowRoot);
      }
    };
    collect(document.body || document.documentElement);
    for (const el of all) {
      if (out.length >= limit) break;
      if (SKIP_TAGS.has(el.tagName.toLowerCase()) || !isVisible(el)) continue;
      if (!relevant(el, "all")) continue;
      const hay = `${roleOf(el)} ${nameOf(el)} ${el.getAttribute("placeholder") || ""} ${el.getAttribute("name") || ""}`.toLowerCase();
      if (words.every((w) => hay.includes(w))) {
        out.push(`${roleOf(el)} "${nameOf(el).replace(/"/g, "'")}" [${refFor(el)}] ${stateOf(el, reveal)}`.trim());
      }
    }
    return out;
  }

  // Coordinates of an element centre in the main frame's viewport.
  function locate(refId, scroll = true) {
    const el = resolve(refId);
    if (!el) return { error: `Element ${refId} not found. Read the page again.` };
    if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), width: r.width, height: r.height };
  }

  function setValue(refId, value) {
    const el = resolve(refId);
    if (!el) return { error: `Element ${refId} not found. Read the page again.` };
    const tag = el.tagName.toLowerCase();
    el.focus();
    if (tag === "select") {
      const opt = [...el.options].find((o) => o.value === String(value) || o.textContent.trim() === String(value));
      if (!opt) return { error: `Option "${value}" not found. Options: ${[...el.options].map((o) => o.textContent.trim()).join(", ")}` };
      el.value = opt.value;
    } else if (tag === "input" && ["checkbox", "radio"].includes((el.type || "").toLowerCase())) {
      const want = value === true || value === "true" || value === "on" || value === 1;
      if (el.checked !== want) el.click();
      return { ok: true, state: el.checked ? "checked" : "unchecked" };
    } else if (el.isContentEditable) {
      el.textContent = String(value);
    } else if ("value" in el) {
      // Use the native setter so React/Vue controlled inputs notice the change.
      const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter ? setter.call(el, String(value)) : (el.value = String(value));
    } else {
      return { error: `Element ${refId} (${tag}) is not a form field.` };
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  }

  function pageText(maxChars = 50000) {
    const main = document.querySelector("main, article, [role=main]") || document.body;
    const t = (main.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    return { url: location.href, title: document.title, text: t.slice(0, maxChars), truncated: t.length > maxChars };
  }

  // file_upload: finds the file input behind an element and tags it, so the
  // service worker can find it from the page's main world.
  //   direct: the element is the input, or a label for it;
  //   near:   the only file input in a close ancestor (hidden input next to
  //           an upload button or drop area).
  const isFileInput = (n) => n?.tagName === "INPUT" && (n.getAttribute("type") || "").toLowerCase() === "file";
  function deepFileInputs(root) {
    const out = [];
    for (const n of root.querySelectorAll("*")) {
      if (isFileInput(n)) out.push(n);
      if (n.shadowRoot) out.push(...deepFileInputs(n.shadowRoot));
    }
    return out;
  }
  function markFileInput(refId, token, mode = "direct") {
    const el = resolve(refId);
    if (!el) return { error: `Element ${refId} not found. Read the page again.` };
    let input = null;
    if (mode === "direct") {
      if (isFileInput(el)) input = el;
      else if (isFileInput(el.control)) input = el.control;
      else if (isFileInput(el.closest("label")?.control)) input = el.closest("label").control;
    } else {
      for (let node = el, i = 0; node && i <= 3; i++) {
        const found = deepFileInputs(node);
        if (found.length) {
          if (found.length === 1) input = found[0];
          break;
        }
        node = node.parentElement || node.getRootNode()?.host || null;
      }
    }
    if (!input) return { marked: false };
    input.setAttribute("data-t3-upload", token);
    return { marked: true };
  }

  window.__t3BridgeReader = { buildTree, find, locate, setValue, pageText, markFileInput };
})();
