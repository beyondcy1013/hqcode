import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const adapter = readFileSync(
  new URL("../static/terminal-android-select-menu.js", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../static/styles-terminal.css", import.meta.url),
  "utf8",
);

assert.match(
  terminalHtml,
  /terminal-android-select-menu\.js\?v=20261115-android-menu-guard400[\s\S]*id="terminal-android-select-menu"[\s\S]*role="menu"/,
  "the terminal page should load one shared Android select command menu",
);

assert.match(
  indexHtml,
  /styles-terminal\.css\?v=[\w-]+[\s\S]*terminal-android-select-menu\.js\?v=20261115-android-menu-guard400[\s\S]*id="favorite-path-select"[\s\S]*id="workspace-history-path-select"[\s\S]*id="terminal-android-select-menu"[\s\S]*role="menu"/,
  "workspace and workspace history selects should use the shared Android command menu",
);

assert.match(
  adapter,
  /\bAndroid\b[\s\S]*WebClxAndroid[\s\S]*document\.addEventListener\("pointerdown"[\s\S]*event\.pointerType !== "touch"/,
  "the adapter should intercept touch selection only for Android clients",
);

assert.match(
  adapter,
  /menuOpenTime[\s\S]*Date\.now\(\)\s*-\s*menuOpenTime\s*<\s*400/,
  "opening gesture and synthesized clicks/pointerdowns must be guarded by menuOpenTime so the dropdown remains open",
);

assert.match(
  adapter,
  /document\.createElement\("button"\)[\s\S]*setAttribute\("role", "menuitem"\)[\s\S]*select\.dispatchEvent\(new Event\("input"[\s\S]*select\.dispatchEvent\(new Event\("change"/,
  "native options should become command buttons while preserving select events",
);

assert.match(
  adapter,
  /select\.closest\("dialog"\) \|\| document\.body[\s\S]*menuHost\.appendChild\(menu\)/,
  "a select inside a modal dialog should keep its command menu in the top layer",
);

assert.doesNotMatch(
  adapter,
  /type\s*=\s*["']radio["']|role["']?,\s*["']radio|menuitemradio/,
  "the Android command menu should not create radio controls",
);

assert.match(
  styles,
  /\.terminal-android-select-menu\s*\{[\s\S]*position:\s*fixed[\s\S]*overflow-y:\s*auto[\s\S]*\.terminal-android-select-menu > button\s*\{[\s\S]*min-height:\s*34px/,
  "the Android select replacement should be a compact scrollable command menu",
);

// Behavioral test: simulate touch gesture sequence and verify menu stays open
class MockElement {
  constructor(tagName, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.parentElement = null;
    this.hidden = false;
    this.classList = {
      classes: new Set(),
      toggle(cls, force) {
        if (force === undefined) {
          if (this.classes.has(cls)) this.classes.delete(cls);
          else this.classes.add(cls);
        } else if (force) {
          this.classes.add(cls);
        } else {
          this.classes.delete(cls);
        }
      }
    };
    this.style = {
      removeProperty(prop) { delete this[prop]; }
    };
    this.listeners = new Map();
    this.dataset = {};
    this.attributes = new Map();
  }
  closest(selector) {
    if (selector === "select" && this.tagName === "SELECT") return this;
    if (selector === "dialog" && this.tagName === "DIALOG") return this;
    return this.parentElement?.closest(selector) || null;
  }
  contains(child) {
    let curr = child;
    while (curr) {
      if (curr === this) return true;
      curr = curr.parentElement;
    }
    return false;
  }
  appendChild(child) {
    if (child.parentElement) {
      const idx = child.parentElement.children.indexOf(child);
      if (idx !== -1) child.parentElement.children.splice(idx, 1);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...newChildren) {
    this.children.forEach((c) => { c.parentElement = null; });
    this.children = [];
    newChildren.forEach((c) => this.appendChild(c));
  }
  setAttribute(k, v) { this.attributes.set(k, v); }
  getAttribute(k) { return this.attributes.get(k) || null; }
  getBoundingClientRect() {
    return { left: 10, top: 100, width: 200, height: 30, right: 210, bottom: 130 };
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    event.target = this;
    const list = this.listeners.get(event.type) || [];
    for (const fn of list) fn(event);
  }
  querySelector() { return null; }
  get isConnected() { return true; }
  focus() {}
}

class MockSelectElement extends MockElement {
  constructor(id) {
    super("select", id);
    this.value = "";
  }
}

class MockOptionElement extends MockElement {
  constructor(value, text) {
    super("option");
    this.value = value;
    this.textContent = text;
    this.selected = false;
  }
}

const docListeners = new Map();
const doc = {
  body: new MockElement("body"),
  documentElement: { clientWidth: 400 },
  getElementById(id) {
    if (id === "terminal-android-select-menu") return menu;
    return null;
  },
  createElement(tag) {
    return new MockElement(tag);
  },
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
  dispatchEvent(event) {
    const list = docListeners.get(event.type) || [];
    for (const fn of list) {
      if (event._stopped) break;
      fn(event);
    }
  }
};

const menu = new MockElement("div", "terminal-android-select-menu");
menu.hidden = true;
doc.body.appendChild(menu);

const select = new MockSelectElement("terminal-specified-task-workspace");
select.appendChild(new MockOptionElement("/home/codes/tools/webClx", "webClx · /home/codes/tools/webClx"));
select.appendChild(new MockOptionElement("/home/codes/tools/other", "other · /home/codes/tools/other"));
doc.body.appendChild(select);

let mockNow = 10000;
const context = {
  navigator: { userAgent: "Android" },
  globalThis: {},
  HTMLSelectElement: MockSelectElement,
  HTMLOptionElement: MockOptionElement,
  HTMLOptGroupElement: class {},
  Event: class {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = opts.bubbles;
    }
  },
  document: doc,
  window: {
    innerWidth: 400,
    innerHeight: 800,
    requestAnimationFrame: (cb) => cb(),
    addEventListener: () => {}
  },
  Date: { now: () => mockNow }
};
context.globalThis = context;

vm.runInNewContext(adapter, context);

function dispatchPointerDown(target, pointerType) {
  const event = {
    type: "pointerdown",
    target,
    pointerType,
    isTrusted: true,
    preventDefault() {},
    stopImmediatePropagation() { this._stopped = true; }
  };
  doc.dispatchEvent(event);
}

function dispatchClick(target) {
  const event = {
    type: "click",
    target,
    isTrusted: true,
    preventDefault() {},
    stopImmediatePropagation() { this._stopped = true; }
  };
  doc.dispatchEvent(event);
}

// 1. First touch: pointerdown opens menu
assert.equal(menu.hidden, true, "menu should start hidden");
dispatchPointerDown(select, "touch");
assert.equal(menu.hidden, false, "menu should open on touch pointerdown");

// 2. Synthetic click from the same touch (e.g. 50ms later) must not dismiss menu
mockNow += 50;
dispatchClick(select);
assert.equal(menu.hidden, false, "menu must stay open after synthesized click from same touch");

// 2b. Synthetic click outside (e.g. 80ms later) from same gesture must not dismiss menu
mockNow += 30;
dispatchClick(doc.body);
assert.equal(menu.hidden, false, "menu must stay open after synthetic click outside within grace period");

// 3. Second touch on the select (e.g. 500ms later) collapses the menu
mockNow += 500;
dispatchPointerDown(select, "touch");
assert.equal(menu.hidden, true, "menu should collapse on second touch on select");
mockNow += 50;
dispatchClick(select);
assert.equal(menu.hidden, true, "menu must stay closed after synthetic click from collapse touch");

// 4. Third touch on select re-opens menu
mockNow += 500;
dispatchPointerDown(select, "touch");
assert.equal(menu.hidden, false, "menu should re-open on third touch on select");
mockNow += 50;
dispatchClick(select);
assert.equal(menu.hidden, false, "menu must stay open");

// 5. User taps option in menu (e.g. 500ms later): selects value and closes menu
mockNow += 500;
const targetOption = menu.children[1];
targetOption.dispatchEvent({
  type: "click",
  target: targetOption,
  preventDefault() {},
  stopPropagation() {}
});
assert.equal(select.value, "/home/codes/tools/other", "select value should update to chosen option");
assert.equal(menu.hidden, true, "menu should close after choosing an option");

