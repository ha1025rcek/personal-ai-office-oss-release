// Run from the repo root with: node --test test/composer.mjs
//
// Issue #14 chat-input UX: Enter (desktop and mobile virtual keyboards) only
// inserts a newline, a message leaves the composer only through the explicit
// Send button, an IME composition keeps its own key, and a clipboard that
// carries text still pastes as multiline text.
//
// The assertions run the *served* inline script of the chat page (built from
// src/web.ts) against a minimal fake DOM, so this covers the code that ships
// rather than a copy of it. No Worker, no browser, no network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import vm from "node:vm";

const fromWrangler = createRequire(import.meta.resolve("wrangler"));
const { build } = fromWrangler("esbuild");

async function buildChatPage() {
  const { outputFiles } = await build({
    entryPoints: ["src/web.ts"],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022"
  });
  const mod = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  const response = await mod.chatPageResponse(new Request("https://office.test/"));
  const html = await response.text();
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 1, "chat page should serve at least one inline script");
  return { html, script: blocks[blocks.length - 1] };
}

let chatPagePromise;
function loadChatPage() {
  if (!chatPagePromise) chatPagePromise = buildChatPage();
  return chatPagePromise;
}

// --- minimal fake DOM -------------------------------------------------------
// Permissive on purpose: the page boots the whole room UI, but these tests
// only drive the composer, so an unknown member reads as a no-op instead of
// failing the boot.
function createDom() {
  const elements = new Map();
  const documentListeners = new Map();

  function listen(store, type, fn) {
    if (!store.has(type)) store.set(type, []);
    store.get(type).push(fn);
  }

  // Sections the page ships with `hidden` in its markup.
  const HIDDEN_BY_DEFAULT = new Set([
    "attach-tray",
    "mention-popup",
    "image-overlay",
    "drop-overlay",
    "login",
    "pinned-bar",
    "filter-bar",
    "search-panel",
    "tags-panel",
    "emoji-panel",
    "admin-panel",
    "naming",
    "error-banner"
  ]);

  function element(id = "", tagName = "div") {
    const listeners = new Map();
    const el = {
      id,
      tagName: tagName.toUpperCase(),
      style: {},
      dataset: {},
      className: "",
      children: [],
      value: "",
      textContent: "",
      innerHTML: "",
      hidden: HIDDEN_BY_DEFAULT.has(id),
      checked: false,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 0,
      offsetHeight: 0,
      clientHeight: 0,
      listeners,
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() {
          return false;
        }
      },
      addEventListener(type, fn) {
        listen(listeners, type, fn);
      },
      removeEventListener() {},
      dispatchEvent(event) {
        for (const fn of listeners.get(event.type) || []) fn(event);
        return true;
      },
      appendChild(child) {
        el.children.push(child);
        return child;
      },
      append(...nodes) {
        el.children.push(...nodes);
      },
      prepend() {},
      insertBefore(child) {
        el.children.push(child);
        return child;
      },
      remove() {},
      setAttribute() {},
      getAttribute() {
        return null;
      },
      removeAttribute() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      focus() {},
      blur() {},
      click() {},
      scrollTo() {},
      scrollIntoView() {},
      closest() {
        return null;
      },
      contains() {
        return false;
      },
      getBoundingClientRect() {
        return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
      },
      requestSubmit() {
        el.dispatchEvent({ type: "submit", preventDefault() {} });
      },
      submit() {},
      setSelectionRange() {},
      insertAdjacentHTML() {},
      replaceChildren() {},
      fire(type, event) {
        for (const fn of listeners.get(type) || []) fn(event);
      }
    };
    // Anything the room UI reaches for beyond this is a no-op: these tests
    // drive the composer, so an unknown member must not fail the boot. A
    // value comparison against a no-op function is false, which keeps
    // loops and "has this node?" checks inert.
    const noop = () => undefined;
    return new Proxy(el, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop === "symbol") return undefined;
        return noop;
      }
    });
  }

  function byId(id) {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  }

  const document = {
    body: element("body", "body"),
    hidden: false,
    documentElement: element("html", "html"),
    getElementById: byId,
    createElement: (tag) => element("", tag),
    createTextNode: (text) => ({ nodeValue: text, textContent: text }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      listen(documentListeners, type, fn);
    },
    removeEventListener() {},
    createRange: () => ({ selectNodeContents() {}, setStart() {}, setEnd() {}, collapse() {} }),
    execCommand: () => true
  };

  const fakeFetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({}),
    text: async () => ""
  });

  class FakeUrl extends URL {}
  FakeUrl.createObjectURL = () => "blob:fake";
  FakeUrl.revokeObjectURL = () => {};

  const storage = {
    store: new Map(),
    getItem(key) {
      return this.store.has(key) ? this.store.get(key) : null;
    },
    setItem(key, value) {
      this.store.set(key, String(value));
    },
    removeItem(key) {
      this.store.delete(key);
    }
  };

  const window = {
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    alert() {},
    confirm: () => false,
    location: { href: "https://office.test/", origin: "https://office.test", search: "", reload() {} },
    localStorage: storage,
    document
  };

  const context = {
    window,
    document,
    localStorage: storage,
    fetch: fakeFetch,
    URL: FakeUrl,
    URLSearchParams,
    AbortController,
    FormData,
    Blob,
    TextEncoder,
    TextDecoder,
    Intl,
    Date,
    Math,
    JSON,
    Promise,
    RegExp,
    Error,
    Uint8Array,
    crypto: globalThis.crypto,
    navigator: { userAgent: "node", clipboard: { writeText: async () => {} } },
    console,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    setInterval: window.setInterval,
    clearInterval: window.clearInterval,
    requestAnimationFrame: window.requestAnimationFrame,
    queueMicrotask
  };

  return { context, byId, documentListeners };
}

function keyEvent(key, props = {}) {
  const event = {
    type: "keydown",
    key,
    keyCode: key === "Enter" ? 13 : 0,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {}
  };
  return Object.assign(event, props);
}

function pasteEvent({ text = "", files = [] } = {}) {
  const event = {
    type: "paste",
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    clipboardData: {
      files,
      getData: (type) => (type === "text/plain" ? text : "")
    }
  };
  return event;
}

function fakeFile(name) {
  return { name, size: 10, type: "image/png" };
}

async function bootComposer() {
  const { html, script } = await loadChatPage();
  const dom = createDom();
  vm.runInNewContext(script, dom.context, { filename: "chat-page-inline.js" });

  return {
    html,
    dom,
    documentListeners: dom.documentListeners,
    form: dom.byId("composer"),
    input: dom.byId("message-input")
  };
}

// --- markup / accessibility ------------------------------------------------
test("served composer keeps multiline input and an explicit Send button", async () => {
  const { html } = await loadChatPage();

  assert.match(html, /<textarea id="message-input"[^>]*rows="1"/);
  assert.match(html, /enterkeyhint="enter"/, "mobile keyboards need an enter (newline) key hint");
  assert.match(html, /aria-describedby="composer-hint"/);
  assert.match(html, /id="composer-hint"/);
  assert.match(html, /<button id="send"[^>]*type="submit"[^>]*aria-label="메시지 보내기"/);
  assert.doesNotMatch(html, /requestSubmit/, "Enter must not submit the composer any more");
});

test("served CSS visually hides the sr-only composer hint", async () => {
  const { html } = await loadChatPage();
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
  const rule = /\.sr-only\s*\{([^}]*)\}/.exec(styles);
  assert.ok(
    rule,
    "the served stylesheet must define .sr-only, or the aria-describedby hint spills into the composer row"
  );
  const declarations = rule[1];
  for (const [name, pattern] of [
    ["position", /position\s*:\s*absolute/],
    ["width", /width\s*:\s*1px/],
    ["height", /height\s*:\s*1px/],
    ["padding", /padding\s*:\s*0\b/],
    ["margin", /margin\s*:\s*-1px/],
    ["overflow", /overflow\s*:\s*hidden/],
    ["clip", /clip\s*:\s*rect\(/],
    ["white-space", /white-space\s*:\s*nowrap/],
    ["border", /border\s*:\s*0\b/]
  ]) {
    assert.match(declarations, pattern, `.sr-only must set ${name} to stay visually hidden`);
  }
  assert.match(html, /<span id="composer-hint" class="sr-only">/, "the hint still uses the class the CSS hides");
});

// --- Enter / Shift+Enter ---------------------------------------------------
test("Enter inserts a newline instead of sending", async () => {
  const { input } = await bootComposer();
  const event = keyEvent("Enter");
  input.fire("keydown", event);

  assert.equal(event.defaultPrevented, false, "Enter keeps the textarea's newline default");
});

test("Shift+Enter also inserts a newline", async () => {
  const { input } = await bootComposer();
  const event = keyEvent("Enter", { shiftKey: true });
  input.fire("keydown", event);

  assert.equal(event.defaultPrevented, false);
});

test("the Send button (form submit) is the way to send", async () => {
  const { form } = await bootComposer();
  const event = {
    type: "submit",
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    }
  };
  form.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true, "the composer handles the Send button submit");
});

// --- IME composition -------------------------------------------------------
test("a key pressed mid-composition belongs to the IME", async () => {
  const { input } = await bootComposer();

  input.fire("compositionstart", { type: "compositionstart" });
  const duringComposition = keyEvent("Enter");
  input.fire("keydown", duringComposition);
  assert.equal(duringComposition.defaultPrevented, false);

  input.fire("compositionend", { type: "compositionend" });
  const afterComposition = keyEvent("Enter", { keyCode: 229 });
  input.fire("keydown", afterComposition);
  assert.equal(afterComposition.defaultPrevented, false, "keyCode 229 (IME processing) is left alone");
});

test("Enter with isComposing set is never handled", async () => {
  const { input } = await bootComposer();
  const event = keyEvent("Enter", { isComposing: true });
  input.fire("keydown", event);

  assert.equal(event.defaultPrevented, false);
});

// --- paste -----------------------------------------------------------------
test("pasting multiline text keeps the text", async () => {
  const { dom, documentListeners } = await bootComposer();
  const event = pasteEvent({ text: "첫 줄\n둘째 줄\n셋째 줄" });
  for (const fn of documentListeners.get("paste") || []) fn(event);

  assert.equal(event.defaultPrevented, false, "text paste must reach the textarea");
  assert.equal(dom.byId("attach-tray").hidden, true, "text paste must not attach anything");
});

test("pasting a file attaches it instead of typing a path", async () => {
  const { dom, documentListeners } = await bootComposer();
  const event = pasteEvent({ files: [fakeFile("shot.png")] });
  for (const fn of documentListeners.get("paste") || []) fn(event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(dom.byId("attach-tray").hidden, false, "the attachment tray shows the file");
});
