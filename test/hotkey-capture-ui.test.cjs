const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createContext, runInContext } = require("node:vm");
const { hotkeyDefaults } = require("../src/playback-hotkeys.cjs");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const ui = join(__dirname, "../src/ui");

function openSettingsUI(begin = async () => {}) {
  class Element extends EventTarget {
    constructor() {
      super();
      this.value = "";
      this.children = [];
      this.attributes = {};
      this.hidden = false;
    }
    querySelectorAll() { return []; }
    replaceChildren() { this.children = []; }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name]; }
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  const elements = new Map();
  const inputs = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const input = (name) => {
    if (!inputs.has(name)) inputs.set(name, new Element());
    return inputs.get(name);
  };
  const names = Object.keys(hotkeyDefaults);
  const rows = names.map((name, index) => {
    const row = new Element();
    row.dataset = { hotkey: name };
    const children = new Map();
    row.querySelector = (selector) => {
      if (!children.has(selector)) children.set(selector, new Element());
      return children.get(selector);
    };
    row.querySelector("strong").textContent = ["Play / Pause", "Next Track", "Previous Track"][index];
    return row;
  });
  const form = element("settings-form");
  form.elements = { namedItem: input };
  form.querySelectorAll = (query) => query === "[data-hotkey]" ? rows : [];
  const tab = element("settings-tab");
  tab.id = "settings-tab";
  tab.setAttribute("aria-controls", "settings-panel");
  const document = Object.assign(new EventTarget(), {
    getElementById: element,
    querySelectorAll: (selector) => selector === '[role="tab"]' ? [tab] : [],
  });
  const window = new EventTarget();
  const statuses = Object.fromEntries(names.map((name) => [name, "Active"]));
  let saved = { ...hotkeyDefaults, FALLBACK_PLAYLISTS: [], FALLBACK_PLAYLIST_URL: "" };
  const view = () => ({
    settings: { ...saved }, hotkeys: { ...statuses }, hotkeyDefaults,
    savedCredentials: {}, restartRequired: false,
  });
  const actions = [];
  const context = createContext({
    document, window, setTimeout, CustomEvent, Event,
    songs: {
      settings: async () => view(),
      beginHotkeyCapture: async () => { actions.push("begin"); await begin(); },
      endHotkeyCapture: async () => { actions.push("end"); return { ...statuses }; },
      saveSettings: async ({ settings }) => {
        actions.push("save");
        saved = { ...settings };
        return view();
      },
    },
  });
  for (const script of ["hotkey-capture.js", "settings.js"])
    runInContext(readFileSync(join(ui, script), "utf8"), context);
  const click = (target) => target.dispatchEvent(new Event("click"));
  const key = (type, values) => document.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), values),
  );
  click(tab);
  return { element, input, rows, click, key, actions, form, window, saved: () => saved };
}

test("Change records only on key release; duplicate bindings remain editable until a unique key is captured", async () => {
  const { element, input, rows, click, key, actions, form, saved } = openSettingsUI();
  const play = rows[0];
  await tick();
  assert.equal(input("HOTKEY_PLAY_PAUSE").value, "Ctrl+Alt+P");
  click(play.querySelector("[data-hotkey-change]"));
  await tick();
  const prompt = element("hotkey-capture-prompt");
  assert.match(prompt.textContent, /Press your desired/);
  key("keydown", { key: "ArrowRight", code: "ArrowRight", ctrlKey: true, altKey: true });
  key("keyup", { key: "ArrowRight", code: "ArrowRight" });
  assert.match(prompt.textContent, /already assigned to Next Track/);
  assert.deepEqual(actions, ["begin"]);
  key("keydown", { key: "F9", code: "F9" });
  assert.match(prompt.textContent, /F9.*release the keys/);
  assert.equal(input("HOTKEY_PLAY_PAUSE").value, "Ctrl+Alt+P");
  key("keyup", { key: "F9", code: "F9" });
  await tick();
  assert.equal(element("hotkey-capture-dialog").open, false);
  assert.equal(input("HOTKEY_PLAY_PAUSE").value, "F9");
  assert.match(play.querySelector("[data-hotkey-status]").textContent, /Unsaved/);
  assert.equal(saved().HOTKEY_PLAY_PAUSE, "Ctrl+Alt+P");
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await tick();
  assert.equal(saved().HOTKEY_PLAY_PAUSE, "F9");
  assert.deepEqual(actions, ["begin", "end", "save"]);
});

test("Cancel during preparation, Escape, focus loss, Clear, and Reset to Defaults preserve the intended values", async () => {
  let ready;
  const pending = new Promise((resolve) => { ready = resolve; });
  const { element, input, rows, click, key, actions, window } = openSettingsUI(() => pending);
  await tick();
  const change = rows[1].querySelector("[data-hotkey-change]");
  click(change);
  click(element("hotkey-capture-cancel"));
  assert.equal(element("hotkey-capture-dialog").open, true);
  ready();
  await tick();
  assert.deepEqual(actions, ["begin", "end"]);
  assert.equal(element("hotkey-capture-dialog").open, false);
  assert.equal(input("HOTKEY_NEXT").value, "Ctrl+Alt+Right");
  click(change);
  await tick();
  key("keydown", { key: "Escape", code: "Escape" });
  await tick();
  assert.equal(element("hotkey-capture-dialog").open, false);
  click(change);
  await tick();
  key("keydown", { key: "F10", code: "F10" });
  window.dispatchEvent(new Event("blur"));
  await tick();
  assert.equal(input("HOTKEY_NEXT").value, "Ctrl+Alt+Right");
  assert.equal(element("hotkey-capture-dialog").open, false);
  click(rows[1].querySelector("[data-hotkey-clear]"));
  assert.equal(input("HOTKEY_NEXT").value, "");
  click(element("hotkey-reset-defaults"));
  assert.equal(input("HOTKEY_NEXT").value, "Ctrl+Alt+Right");
  assert.deepEqual(actions, ["begin", "end", "begin", "end", "begin", "end"]);
});
