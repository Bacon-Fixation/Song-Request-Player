const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, rm, readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { RequestQueue } = require("../src/queue.cjs");
const { parseTrack } = require("../src/links.cjs");
const { createHotkeys, normalizeHotkey } = require("../src/playback-hotkeys.cjs");
const { capturedHotkey } = require("../src/ui/hotkey-capture.js");

const host = { source: "desktop", id: "host", name: "Host" };
const viewer = { source: "twitch", id: "viewer", name: "Viewer" };
const track = (number) => parseTrack("https://youtu.be/" + String(number).padStart(11, "0"));
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "srp-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "queue.json");
  const limits = { total: 50, perViewer: 5, cooldownMs: 0 };
  return { queue: new RequestQueue(file, limits), file, reopen: () => new RequestQueue(file, limits) };
}

test("previous travels backward and next preserves request order and metadata", async (t) => {
  const { queue, reopen } = await fixture(t);
  const a = queue.addTrack(track(1), viewer, 0, track(9));
  const b = queue.addTrack(track(2), host);
  const c = queue.addTrack(track(3), host);
  queue.addTrack(track(4), host);
  queue.start();
  assert.equal(queue.previous(a.id), false);
  queue.advance(a.id);
  queue.advance(b.id);
  assert.equal(queue.previous("stale"), false);
  assert.equal(queue.previous(c.id), true);
  assert.equal(queue.state.current.track.url, b.track.url);
  assert.notEqual(queue.state.current.id, b.id);
  assert.equal(queue.previous(queue.state.current.id), true);
  assert.deepEqual(queue.state.current.requester, viewer);
  assert.deepEqual(queue.state.current.original, a.original);
  assert.deepEqual(queue.state.pending.map((entry) => entry.track.url), [2, 3, 4].map((n) => track(n).url));
  queue.advance(a.id); // delayed event from original playback must not advance
  assert.equal(queue.state.current.track.url, a.track.url);
  queue.advance(queue.state.current.id);
  assert.equal(queue.state.current.track.url, b.track.url);
  const restored = reopen();
  assert.equal(restored.previous(restored.state.current.id), true);
  assert.equal(restored.state.current.track.url, a.track.url);
});

test("fallback replay resumes interrupted fallback after real requests and does not save it as a request", async (t) => {
  const { queue, file } = await fixture(t);
  queue.startFallback(track(1));
  queue.advance(queue.state.current.id);
  queue.startFallback(track(2));
  assert.equal(queue.previous(queue.state.current.id), true);
  assert.equal(queue.state.current.track.url, track(1).url);
  queue.addTrack(track(3), viewer);
  queue.advance(queue.state.current.id);
  assert.equal(queue.state.current.track.url, track(3).url);
  queue.advance(queue.state.current.id);
  assert.equal(queue.state.current.track.url, track(2).url);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.current, null);
  assert.equal(saved.fallbackResume, undefined);
  assert.deepEqual(saved.pending, []);
});

test("history is bounded, persisted, and can be replayed from an empty queue", async (t) => {
  const { queue, reopen } = await fixture(t);
  for (let n = 1; n <= 55; n++) {
    queue.addTrack(track(n), host);
    queue.start();
    queue.advance(queue.state.current.id);
  }
  assert.equal(queue.state.history.length, 50);
  const restored = reopen();
  assert.equal(restored.previous(null), true);
  assert.equal(restored.state.current.track.url, track(55).url);
  assert.equal(restored.state.history.length, 49);
});

test("global shortcuts report conflicts, dispatch actions, replace and release bindings", () => {
  const bindings = new Map();
  const calls = [];
  const registrar = {
    register(key, callback) {
      if (key === "F10") return false;
      if (key === "F11") throw new Error("unsupported");
      bindings.set(key, callback);
      return true;
    },
    unregister(key) { bindings.delete(key); },
  };
  const hotkeys = createHotkeys(registrar, (action) => calls.push(action));
  hotkeys.apply({ HOTKEY_PLAY_PAUSE: "F9", HOTKEY_NEXT: "F10", HOTKEY_PREVIOUS: "F11" });
  assert.equal(hotkeys.view().HOTKEY_PLAY_PAUSE, "Active");
  assert.match(hotkeys.view().HOTKEY_NEXT, /Unavailable/);
  assert.match(hotkeys.view().HOTKEY_PREVIOUS, /Unavailable/);
  bindings.get("F9")();
  hotkeys.apply({ HOTKEY_PLAY_PAUSE: "", HOTKEY_NEXT: "F8", HOTKEY_PREVIOUS: "F7" });
  assert.equal(bindings.has("F9"), false);
  bindings.get("F8")();
  bindings.get("F7")();
  assert.deepEqual(calls, ["playPause", "next", "previous"]);
  hotkeys.clear();
  assert.equal(bindings.size, 0);
  assert.equal(normalizeHotkey("shift + ctrl + ArrowLeft"), "Ctrl+Shift+Left");
});

test("recording suspends registered shortcuts, blocks stale callbacks, and restores the current configuration", () => {
  const bindings = new Map();
  const calls = [];
  const hotkeys = createHotkeys({
    register(key, callback) { bindings.set(key, callback); return true; },
    unregister(key) { bindings.delete(key); },
  }, (action) => calls.push(action));
  hotkeys.apply({ HOTKEY_PLAY_PAUSE: "F9", HOTKEY_NEXT: "F10", HOTKEY_PREVIOUS: "" });
  const oldCallback = bindings.get("F9");
  hotkeys.suspend();
  hotkeys.suspend();
  assert.equal(bindings.size, 0);
  oldCallback();
  assert.deepEqual(calls, []);
  hotkeys.apply({ HOTKEY_PLAY_PAUSE: "F8", HOTKEY_NEXT: "F10", HOTKEY_PREVIOUS: "" });
  assert.equal(bindings.size, 0);
  hotkeys.resume();
  hotkeys.resume();
  assert.equal(bindings.size, 2);
  assert.equal(bindings.has("F9"), false);
  bindings.get("F8")();
  assert.deepEqual(calls, ["playPause"]);
});

test("keyboard event capture supports modifiers, function/media keys, and common keypad keys", () => {
  for (const [event, expected] of [
    [{ key: "p", code: "KeyP", ctrlKey: true, altKey: true }, "Ctrl+Alt+P"],
    [{ key: "ArrowRight", ctrlKey: true, altKey: true }, "Ctrl+Alt+Right"],
    [{ key: "ArrowLeft", shiftKey: true, metaKey: true }, "Shift+Super+Left"],
    [{ key: "F9" }, "F9"],
    [{ key: "MediaTrackPrevious" }, "MediaPreviousTrack"],
    [{ key: "MediaTrackNext" }, "MediaNextTrack"],
    [{ key: "3", code: "Numpad3", ctrlKey: true }, "Ctrl+num3"],
    [{ key: "!", code: "Digit1", shiftKey: true, ctrlKey: true }, "Ctrl+Shift+1"],
    [{ key: "Control", ctrlKey: true }, null],
    [{ key: "a" }, ""],
    [{ key: "Unidentified" }, ""],
  ]) {
    const actual = capturedHotkey(event);
    assert.equal(actual, expected);
    if (actual) assert.equal(normalizeHotkey(actual), actual);
  }
});
