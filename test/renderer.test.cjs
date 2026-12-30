const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const ui = join(__dirname, "../src/ui");
const source = readFileSync(join(ui, "app.js"), "utf8");
const help = readFileSync(join(ui, "help.js"), "utf8");
const html = readFileSync(join(ui, "index.html"), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const snapshot = {
  current: null,
  pending: [],
  volume: 65,
  playerUrl: "http://127.0.0.1:12345/player.html",
  statuses: { twitch: "OAuth token needed", discord: "Connected" },
};

function openPlayer(initialState, actions = {}, audioFeatures = {}) {
  const createElement = () =>
    Object.assign(new EventTarget(), {
      append() {},
      setAttribute() {},
      replaceChildren() {},
      querySelectorAll: () => [],
    });
  const elements = new Map(
    Array.from(html.matchAll(/id="([^"]+)"/g), ([, id]) => [
      id,
      createElement(),
    ]),
  );
  const element = (id) => elements.get(id);
  for (const id of ["audio", "audio-next"]) {
    const deck = element(id);
    deck.id = id;
    deck.classList = { add() {} };
    deck.hasAttribute = (name) => Boolean(deck[name]);
    deck.removeAttribute = (name) => {
      delete deck[name];
    };
    deck.play = async () => {
      deck.paused = false;
    };
    deck.pause = () => {
      deck.paused = true;
    };
    deck.load = () => {};
  }
  const spotifyStep = Object.assign(createElement(), {
    dataset: { step: "spotify" },
    setAttribute() {},
  });
  element("help-panel").querySelectorAll = (selector) =>
    selector === "[data-step]" ? [spotifyStep] : [];
  const document = Object.assign(new EventTarget(), {
    getElementById: element,
    createElement: (name) =>
      name === "iframe" && audioFeatures.providerFrame
        ? audioFeatures.providerFrame
        : createElement(),
  });
  let publish, hotkey;
  const context = createContext({
    document,
    window: new EventTarget(),
    URL,
    CustomEvent,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    ...audioFeatures,
    songs: {
      state: () => initialState,
      onState: (callback) => {
        publish = callback;
      },
      onHotkey: (callback) => {
        hotkey = callback;
      },
      ...actions,
    },
  });
  runInContext(source, context);
  runInContext(help, context);
  return { element, publish, hotkey, context };
}

test("transport hotkeys use the same guarded actions as the player buttons", async () => {
  const current = {
    id: "current",
    track: { provider: "youtube", title: "Track", url: "https://youtu.be/abcdefghijk" },
    requester: { source: "desktop", name: "Host" },
  };
  const calls = [];
  const { element, publish, hotkey } = openPlayer(
    Promise.resolve({ ...snapshot, pending: [current] }),
    {
      start: async () => calls.push("start"),
      previous: async (...args) => calls.push(["previous", ...args]),
      advance: async (...args) => calls.push(["next", ...args]),
    },
  );
  await tick();
  assert.equal(element("previous").disabled, true);
  hotkey("previous");
  hotkey("playPause");
  await tick();
  assert.deepEqual(calls, ["start"]);
  publish({ ...snapshot, current, previousAvailable: true });
  await tick();
  assert.equal(element("previous").disabled, false);
  hotkey("previous");
  hotkey("next"); // busy until the previous-track action completes
  await tick();
  hotkey("next");
  await tick();
  assert.deepEqual(calls.slice(1), [
    ["previous", "current", current.track.url],
    ["next", "current", null, current.track.url],
  ]);
});

test("the virtual cable route opens Windows audio settings and has no OBS mute control", async () => {
  const opened = [];
  const { element } = openPlayer(
    Promise.resolve({
      ...snapshot,
      useVirtualCable: true,
      windowsVolumeMixer: true,
    }),
    { openWindowsVolumeMixer: async () => opened.push("volume mixer") },
  );
  await tick();
  assert.equal(element("mute-host").hidden, true);
  assert.equal(element("open-audio-mixer").hidden, false);
  assert.match(element("obs-audio-status").textContent, /virtual cable/);
  element("open-audio-mixer").dispatchEvent(new Event("click"));
  await tick();
  assert.deepEqual(opened, ["volume mixer"]);
});

test("startup push recovers the player when the initial state request fails", async () => {
  const { element, publish } = openPlayer(
    Promise.reject(new Error("Player action unavailable.")),
  );
  await tick();
  assert.match(
    element("notice").textContent,
    /Could not load the player state/,
  );
  publish({ ...snapshot, appVersion: "0.1.38" });
  assert.equal(element("app-title").textContent, "Song Request Player v0.1.38");
  assert.equal(element("notice").hidden, true);
  assert.equal(element("discord").textContent, "Connected");
  assert.equal(element("twitch").textContent, "OAuth token needed");
  assert.equal(element("spotify-connect").disabled, false);
});

test("a late startup response does not overwrite a newer connection update", async () => {
  const initial = Promise.withResolvers();
  const { element, publish } = openPlayer(initial.promise);
  publish(snapshot);
  initial.resolve({
    ...snapshot,
    statuses: { twitch: "Disabled", discord: "Connecting" },
  });
  await tick();
  assert.equal(element("discord").textContent, "Connected");
  assert.equal(element("twitch").textContent, "OAuth token needed");
});

test("player starts a marked first chat request and waits on saved pending requests", async () => {
  const first = {
    id: "first",
    track: { title: "Track", provider: "youtube" },
    requester: { source: "twitch", name: "Viewer" },
  };
  let starts = 0;
  const { publish } = openPlayer(
    Promise.resolve({ ...snapshot, pending: [first] }),
    {
      start: async () => {
        starts++;
      },
    },
  );
  await tick();
  assert.equal(starts, 0);
  publish({ ...snapshot, pending: [first], autoplayRequestId: "first" });
  await tick();
  assert.equal(starts, 1);
});

test("desktop request choices follow the enabled providers", async () => {
  const { element, publish } = openPlayer(Promise.resolve(snapshot));
  await tick();
  const select = element("request-service");
  const options = ["auto", "youtube", "audius"].map((value) => ({ value }));
  select.options = options;
  select.value = "audius";
  publish({ ...snapshot, enabledRequestServices: ["youtube"] });
  assert.equal(select.value, "auto");
  assert.equal(options[2].hidden, true);
  assert.equal(element("add-request").disabled, false);
  publish({ ...snapshot, enabledRequestServices: [] });
  assert.equal(element("add-request").disabled, true);
  publish({ ...snapshot, enabledRequestServices: ["audius"] });
  assert.equal(options[2].disabled, false);
  assert.match(element("link").placeholder, /select a service/);
});

test("player starts one automatic match for a current Spotify entry when enabled", async () => {
  const calls = [];
  const current = {
    id: "spotify",
    track: { title: "Track", provider: "spotify" },
    requester: { source: "desktop", name: "Host" },
  };
  const state = { ...snapshot, current, spotifyYouTubeAuto: true };
  const { publish } = openPlayer(Promise.resolve(state), {
    alternatives: async (...args) => {
      calls.push(args);
      return { query: "Artist Track", results: [] };
    },
  });
  await tick();
  publish({ ...state, volume: 12 });
  await tick();
  assert.deepEqual(calls, [["spotify", "", true]]);
});

test("starting playback resolves a restored Apple Music request and continues after a miss", async () => {
  const current = {
    id: "apple",
    track: { title: "Track", provider: "apple-music" },
    requester: { source: "twitch", name: "Viewer" },
  };
  const next = {
    ...current,
    id: "next",
    track: {
      title: "Next",
      provider: "local",
      url: "http://127.0.0.1:12345/audio/next",
    },
  };
  const calls = [];
  const resolution = Promise.withResolvers();
  const { element, publish } = openPlayer(
    Promise.resolve({ ...snapshot, current, spotifyConnected: true }),
    {
      resolveApplePlayback(id) {
        calls.push(id);
        return resolution.promise;
      },
    },
  );
  await tick();
  assert.equal(element("phase").textContent, "Needs a Source");
  assert.equal(element("play").disabled, false);
  assert.equal(element("spotify").hidden, true);
  assert.equal(element("spotify-export").disabled, true);
  element("play").dispatchEvent(new Event("click"));
  assert.deepEqual(calls, ["apple"]);
  assert.equal(element("phase").textContent, "Finding a Version");
  assert.equal(element("play").disabled, true);
  publish({ ...snapshot, current: next });
  resolution.resolve({ skipped: true, title: "Track" });
  await tick();
  assert.equal(element("audio").src, next.track.url);
  assert.match(element("notice").textContent, /Skipped "Track"/);
});

test("an Apple Music match that cannot be played advances without waiting for a manual selection", async () => {
  const provider = new EventTarget();
  const frame = { contentWindow: null, remove() {} };
  const entry = {
    id: "apple",
    original: { title: "Track", provider: "apple-music" },
    track: {
      title: "Track",
      provider: "youtube",
      url: "https://www.youtube.com/watch?v=abcdefghijk",
    },
    requester: { source: "twitch", name: "Viewer" },
  };
  const calls = [];
  const { element } = openPlayer(
    Promise.resolve({ ...snapshot, current: entry }),
    {
      playbackStopped: async () => {},
      advance: async (...args) => {
        calls.push(args);
        return true;
      },
    },
    { window: provider, providerFrame: frame },
  );
  await tick();
  element("play").dispatchEvent(new Event("click"));
  provider.dispatchEvent(
    new MessageEvent("message", {
      origin: new URL(snapshot.playerUrl).origin,
      source: null,
      data: { type: "status", status: "embedding-blocked" },
    }),
  );
  await tick();
  assert.deepEqual(calls, [[entry.id, null, entry.track.url]]);
  assert.match(element("notice").textContent, /YouTube version could not play/);
});

test("player copies the OBS URL and reports when local audio starts, pauses and ends", async () => {
  const calls = [];
  const url = "http://127.0.0.1:12345/audio/test";
  const current = {
    id: "test",
    track: { title: "Song", provider: "local", url },
    requester: { name: "Host", source: "desktop" },
  };
  const { element } = openPlayer(
    Promise.resolve({ ...snapshot, current, overlayAvailable: true }),
    {
      copyOverlayUrl: async () => {
        calls.push("copy");
      },
      playbackStarted: async (...args) => {
        calls.push(["start", ...args]);
      },
      playbackStopped: async (...args) => {
        calls.push(["stop", ...args]);
      },
      playbackTelemetry: async (...args) => {
        calls.push(["sample", ...args]);
      },
      advance: async (id) => {
        calls.push(["advance", id]);
      },
    },
  );
  await tick();
  assert.equal(element("copy-obs-overlay").disabled, false);
  element("copy-obs-overlay").dispatchEvent(new Event("click"));
  await tick();
  assert.equal(
    element("obs-overlay-status").textContent,
    "Overlay URL copied.",
  );
  element("play").dispatchEvent(new Event("click"));
  assert.deepEqual(calls, ["copy"]);
  const audio = element("audio");
  audio.currentSrc = url;
  audio.currentTime = 12;
  audio.duration = 180;
  for (const event of ["playing", "pause", "playing", "ended"]) {
    audio.dispatchEvent(new Event(event));
    await tick();
  }
  const sample = [
    "sample",
    "test",
    url,
    { elapsed: 12, duration: 180, level: undefined, visualization: undefined },
  ];
  assert.deepEqual(structuredClone(calls), [
    "copy",
    ["start", "test", url, 12],
    sample,
    ["stop", "test", url],
    ["start", "test", url, 12],
    sample,
    ["stop", "test", url],
    ["advance", "test"],
  ]);
});

test("a local replacement with the same queue ID reloads audio and ignores old media events", async () => {
  const calls = [];
  const first = { id: "same-id", track: { title: "First", provider: "local", url: "http://127.0.0.1:12345/audio/first" }, requester: { name: "Host", source: "desktop" } };
  const next = { ...first, track: { ...first.track, title: "Second", url: "http://127.0.0.1:12345/audio/second" } };
  const { element, publish } = openPlayer(Promise.resolve({ ...snapshot, current: first }), {
    playbackStarted: async () => {},
    playbackStopped: async () => {},
    advance: async (...args) => calls.push(args),
  });
  await tick();
  element("play").dispatchEvent(new Event("click"));
  await tick();
  const audio = element("audio");
  assert.equal(audio.src, first.track.url);
  audio.currentSrc = first.track.url;
  publish({ ...snapshot, current: next });
  await tick();
  assert.equal(audio.src, next.track.url);
  audio.dispatchEvent(new Event("ended"));
  await tick();
  assert.deepEqual(calls, []);
  audio.currentSrc = next.track.url;
  audio.dispatchEvent(new Event("ended"));
  await tick();
  assert.deepEqual(calls, [[next.id, null, next.track.url]]);
});

test("failed native playback unloads the audio and allows a retry", async () => {
  const url = "http://127.0.0.1:12345/audio/failure";
  const current = {
    id: "failure",
    track: { title: "Song", provider: "local", url },
    requester: { name: "Host", source: "desktop" },
  };
  let stops = 0;
  const { element } = openPlayer(
    Promise.resolve({ ...snapshot, current }),
    {
      playbackStopped: async () => {},
    },
    {
      AudioContext: class {},
      createVolumeNormalizer: () => ({
        configure() {},
        start() {},
        stop() {
          stops++;
        },
        async resume() {},
        volume() {},
        fade() {},
      }),
    },
  );
  await tick();
  element("play").dispatchEvent(new Event("click"));
  await tick();
  const audio = element("audio");
  audio.currentSrc = url;
  audio.dispatchEvent(new Event("error"));
  assert.equal(element("phase").textContent, "Playback Failed");
  assert.equal(audio.src, undefined);
  assert.equal(audio.paused, true);
  assert.equal(stops, 1);
  element("play").dispatchEvent(new Event("click"));
  await tick();
  assert.equal(audio.src, url);
  assert.equal(audio.paused, false);
});

test("overlay telemetry keeps one IPC call in flight during a slow reply", async () => {
  const url = "http://127.0.0.1:12345/audio/slow";
  const current = {
    id: "slow",
    track: { title: "Song", provider: "local", url },
    requester: { name: "Host", source: "desktop" },
  };
  const reply = Promise.withResolvers();
  let poll;
  let samples = 0;
  const { element } = openPlayer(
    Promise.resolve({ ...snapshot, current, overlayAvailable: true }),
    {
      playbackStarted: async () => {},
      playbackStopped: async () => {},
      playbackTelemetry: () => {
        samples++;
        return reply.promise;
      },
    },
    {
      setInterval(callback) {
        poll = callback;
        return 1;
      },
    },
  );
  await tick();
  element("play").dispatchEvent(new Event("click"));
  await tick();
  const audio = element("audio");
  audio.currentSrc = url;
  audio.dispatchEvent(new Event("playing"));
  for (let i = 0; i < 20; i++) poll();
  assert.equal(samples, 1);
  reply.resolve();
  await tick();
  poll();
  assert.equal(samples, 2);
});

test("native audio overlaps the outgoing track and ramps both decks after the next starts", async () => {
  const ramps = [];
  const advances = [];
  const track = (id) => ({
    id,
    track: {
      provider: "local",
      title: id,
      url: "http://127.0.0.1:12345/audio/" + id,
    },
    requester: { source: "desktop", name: "Host" },
  });
  const [first, next] = ["first", "next"].map(track);
  const start = {
    ...snapshot,
    current: first,
    pending: [next],
    audioCrossfade: 4,
  };
  const { element, publish } = openPlayer(
    Promise.resolve(start),
    {
      advance: async (...args) => {
        advances.push(args);
        publish({ ...start, current: next, pending: [] });
      },
      playbackStarted: async () => {},
      playbackStopped: async () => {},
    },
    {
      AudioContext: class {},
      createVolumeNormalizer: (deck) => ({
        configure() {},
        start() {},
        stop() {},
        async resume() {},
        volume() {},
        fade: (...args) => ramps.push([deck.id, ...args]),
      }),
    },
  );
  await tick();
  element("play").dispatchEvent(new Event("click"));
  await tick();
  const oldDeck = element("audio");
  Object.assign(oldDeck, {
    currentSrc: first.track.url,
    currentTime: 96.5,
    duration: 100,
  });
  oldDeck.dispatchEvent(new Event("playing"));
  oldDeck.dispatchEvent(new Event("timeupdate"));
  await tick();
  assert.deepEqual(advances, [["first", "next", start.current.track.url]]);
  assert.equal(oldDeck.paused, false);
  const newDeck = element("audio-next");
  assert.equal(newDeck.src, next.track.url);
  assert.deepEqual(ramps.at(-1), ["audio-next", 0]);
  newDeck.currentSrc = next.track.url;
  newDeck.dispatchEvent(new Event("playing"));
  assert.deepEqual(ramps.slice(-2), [
    ["audio", 0, 3.5],
    ["audio-next", 1, 3.5],
  ]);
});

test("OBS browser renderer shows selected media details, updates the theme and clears when idle", async () => {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id))
      elements.set(
        id,
        Object.assign(new EventTarget(), {
          removeAttribute(name) {
            delete this[name];
          },
        }),
      );
    return elements.get(id);
  };
  const css = new Map();
  const card = element("card");
  card.style = { setProperty: (name, value) => css.set(name, value) };
  const appearance = {
    background: "#123456",
    text: "#ffffff",
    accent: "#00ffaa",
    opacity: 0.5,
    width: 500,
    titleSize: 36,
    padding: 20,
    radius: 6,
    artworkSize: 96,
    avatarSize: 30,
    progressHeight: 8,
    dotSize: 14,
    progressDot: true,
  };
  const track = {
    id: "first",
    title: "Song",
    requester: "Viewer",
    artwork: "https://i1.sndcdn.com/art.jpg",
    appearance,
    avatar: "https://yt3.ggpht.com/viewer",
    progress: 0.25,
    elapsed: 65,
    duration: 3720,
    level: 0.6,
    visualization: { mode: "spectrum", values: new Array(28).fill(128) },
  };
  const canvas = element("track-visualization");
  const bars = [];
  Object.assign(canvas, {
    width: 840,
    height: 100,
    getContext: () => ({
      clearRect() {},
      fillRect: (...args) => bars.push(args),
    }),
  });
  let data = track;
  let pollFailed = false;
  let now = 1000;
  element("track-progress-wrap").style = {
    setProperty: (name, value) => css.set(name, value),
  };
  let refresh;
  const context = createContext({
    document: { querySelector: () => card, getElementById: element },
    AbortSignal,
    Date: { now: () => now },
    fetch: async () => ({ ok: !pollFailed, json: async () => data }),
    setTimeout: (callback) => {
      refresh = callback;
    },
  });
  runInContext(readFileSync(join(ui, "now-playing.js"), "utf8"), context);
  await tick();
  assert.equal(card.hidden, false);
  assert.equal(css.get("--background"), "#12345680");
  assert.equal(css.get("--width"), "500px");
  assert.equal(element("track-time").textContent, "1:05 / 1:02:00");
  pollFailed = true;
  await refresh();
  assert.equal(card.hidden, false);
  now += 8001;
  await refresh();
  assert.equal(card.hidden, true);
  assert.equal(element("track-artwork").src, undefined);
  assert.equal(element("requester-avatar").src, undefined);
  pollFailed = false;
  await refresh();
  assert.equal(css.get("--progress"), "25%");
  assert.equal(css.get("--dot-size"), "14px");
  assert.equal(element("track-progress-dot").hidden, false);
  assert.equal(element("track-level").value, 0.6);
  assert.equal(canvas.hidden, false);
  assert.equal(bars.length, 56);
  const image = element("track-artwork");
  assert.equal(image.src, track.artwork);
  image.dispatchEvent(new Event("load"));
  assert.equal(image.hidden, false);
  const avatar = element("requester-avatar");
  assert.equal(avatar.src, track.avatar);
  avatar.dispatchEvent(new Event("load"));
  assert.equal(avatar.hidden, false);
  data = {
    ...track,
    avatar: null,
    artwork: null,
    duration: null,
    progress: null,
    level: null,
    visualization: null,
    appearance: { ...appearance, width: 720 },
  };
  await refresh();
  assert.equal(css.get("--width"), "720px");
  assert.equal(element("track-time").textContent, "1:05 elapsed");
  assert.equal(element("track-progress-wrap").hidden, true);
  assert.equal(element("track-progress-dot").hidden, true);
  assert.equal(avatar.hidden, true);
  assert.equal(element("track-meter").hidden, true);
  assert.equal(image.hidden, true);
  assert.equal(canvas.hidden, true);
  const outgoing = Object.assign(new EventTarget(), {
    querySelector: () => null,
    querySelectorAll: () => [],
    style: card.style,
    classList: { add: (name) => assert.equal(name, "track-outgoing") },
    setAttribute() {},
    remove() {
      this.removed = true;
    },
  });
  Object.assign(card, {
    cloneNode: () => outgoing,
    after: (layer) => assert.equal(layer, outgoing),
    getBoundingClientRect: () => ({ width: 720 }),
  });
  data = { ...data, transitioning: true };
  await refresh();
  assert.equal(card.hidden, false);
  data = { ...data, id: "second", title: "Next", transitioning: false };
  await refresh();
  assert.equal(card.hidden, false);
  assert.equal(element("track-title").textContent, "Next");
  assert.equal(outgoing.removed, undefined);
  outgoing.dispatchEvent(new Event("animationend"));
  assert.equal(outgoing.removed, true);
  data = null;
  await refresh();
  assert.equal(card.hidden, true);
});

test("player previews master and Discord trim separately and commits both values", async () => {
  const calls = [];
  const { element } = openPlayer(
    Promise.resolve({
      ...snapshot,
      discordVoice: { configured: true },
      discordVolume: 30,
    }),
    {
      previewDiscordGain: async (volume, trim) =>
        calls.push(["preview", volume, trim]),
      volume: async (value) => calls.push(["master", value]),
      discordVolume: async (value) => calls.push(["discord", value]),
    },
  );
  await tick();
  assert.equal(element("discord-volume").value, 30);
  assert.equal(element("discord-volume-value").value, "30%");
  element("volume").value = "20";
  element("volume").dispatchEvent(new Event("input"));
  element("volume").dispatchEvent(new Event("change"));
  element("discord-volume").value = "0";
  element("discord-volume").dispatchEvent(new Event("input"));
  element("discord-volume").dispatchEvent(new Event("change"));
  await tick();
  assert.deepEqual(calls, [
    ["preview", 20, undefined],
    ["master", 20],
    ["preview", undefined, 0],
    ["discord", 0],
  ]);
  assert.equal(element("discord-volume-value").value, "0%");
  assert.equal(element("volume-value").value, "20%");
});

test("Discord monitoring suppresses only local playback and restores it when Discord stops", async () => {
  const changes = [];
  const local = {
    id: "song",
    track: {
      provider: "local",
      url: "http://127.0.0.1:12345/audio/song",
      title: "Song",
    },
    requester: { name: "Host" },
  };
  const base = {
    ...snapshot,
    current: local,
    discordVoice: { configured: true },
    discordMonitor: "auto",
    discordMonitoring: { active: false, userConfigured: true },
  };
  const { element, publish } = openPlayer(Promise.resolve(base), {
    discordMonitor: async (mode) => changes.push(mode),
  });
  await tick();
  assert.equal(element("discord-monitor").value, "auto");
  publish({
    ...base,
    discordMonitoring: { active: true, userConfigured: true, inChannel: true },
  });
  assert.equal(element("audio").muted, true);
  assert.match(
    element("discord-monitor-status").textContent,
    /Listening through Discord/,
  );
  publish(base);
  assert.equal(element("audio").muted, false);
  publish({
    ...base,
    useVirtualCable: true,
    discordMonitoring: { active: true, userConfigured: true },
  });
  assert.equal(element("audio").muted, false);
  assert.match(
    element("discord-monitor-status").textContent,
    /cable feed stays on/,
  );
  element("discord-monitor").value = "normal";
  element("discord-monitor").dispatchEvent(new Event("change"));
  await tick();
  assert.deepEqual(changes, ["normal"]);
});

test("Discord playback controls are hidden until voice setup is saved and remain available during reconnect", async () => {
  const changes = [];
  const base = {
    ...snapshot,
    discordVoice: { configured: false },
    discordMonitor: "auto",
    discordVolume: 35,
  };
  const { element, publish } = openPlayer(Promise.resolve(base), {
    discordMonitor: async (value) => changes.push(value),
    discordVolume: async (value) => changes.push(value),
    previewDiscordGain: async (_value, trim) => changes.push(trim),
  });
  await tick();
  assert.equal(element("discord-trim-control").hidden, true);
  assert.equal(element("discord-monitor-controls").hidden, true);
  assert.equal(element("discord-volume").disabled, true);
  assert.equal(element("discord-monitor").disabled, true);
  element("discord-monitor").dispatchEvent(new Event("change"));
  element("discord-volume").dispatchEvent(new Event("input"));
  element("discord-volume").dispatchEvent(new Event("change"));
  assert.deepEqual(changes, []);
  assert.equal(element("volume").disabled, undefined);
  publish({
    ...base,
    discordVoice: { configured: true, available: false },
    statuses: { ...snapshot.statuses, discord: "Reconnecting" },
  });
  assert.equal(element("discord-trim-control").hidden, false);
  assert.equal(element("discord-monitor-controls").hidden, false);
  assert.equal(element("discord-volume").disabled, false);
  assert.equal(element("discord-monitor").disabled, false);
  assert.equal(element("discord-volume").value, 35);
  assert.equal(element("discord-monitor").value, "auto");
  publish(base);
  assert.equal(element("discord-trim-control").hidden, true);
  assert.equal(element("discord-monitor-controls").hidden, true);
});

test("connection controls toggle saved service state independently and report inline failures", async () => {
  const calls = [];
  const connections = {
    twitch: { configured: true, enabled: true },
    discord: { configured: true, enabled: false },
    youtube: { configured: false, enabled: true },
    spotify: { configured: true, enabled: false },
  };
  const state = {
    ...snapshot,
    serviceConnections: connections,
    spotifySessionSaved: true,
    spotifyConnected: false,
  };
  const { element, publish } = openPlayer(Promise.resolve(state), {
    setServiceConnection: async (...args) => {
      calls.push(args);
      if (args[0] === "discord" && args[1] === false)
        throw new Error("Connection could not be changed");
    },
    connectSpotify: async () => {
      calls.push(["spotify", true]);
    },
    disconnectSpotify: async () => {
      calls.push(["spotify", false]);
    },
  });
  await tick();
  assert.equal(
    element("twitch-connection-toggle").textContent,
    "Disconnect Twitch",
  );
  assert.equal(
    element("discord-connection-toggle").textContent,
    "Connect Discord",
  );
  assert.equal(element("youtube-connection-toggle").disabled, true);
  assert.equal(element("spotify-connect").textContent, "Connect Spotify");
  assert.equal(element("spotify-forget").hidden, false);
  element("twitch-connection-toggle").dispatchEvent(new Event("click"));
  element("discord-connection-toggle").dispatchEvent(new Event("click"));
  element("spotify-connect").dispatchEvent(new Event("click"));
  await tick();
  assert.deepEqual(calls, [
    ["twitch", false],
    ["discord", true],
    ["spotify", true],
  ]);
  publish({
    ...state,
    serviceConnections: {
      ...connections,
      twitch: { configured: true, enabled: false },
      discord: { configured: true, enabled: true },
    },
    spotifyConnected: true,
  });
  assert.equal(
    element("twitch-connection-toggle").textContent,
    "Connect Twitch",
  );
  assert.equal(
    element("discord-connection-toggle").textContent,
    "Disconnect Discord",
  );
  assert.equal(element("retry-twitch-rewards").disabled, true);
  element("spotify-connect").dispatchEvent(new Event("click"));
  await tick();
  assert.deepEqual(calls.at(-1), ["spotify", false]);
  element("discord-connection-toggle").dispatchEvent(new Event("click"));
  await tick();
  assert.equal(
    element("discord-service-status").textContent,
    "Connection could not be changed",
  );
});

test("Help wizard contains every service setup step and aligned form fields", () => {
  const panel = html.slice(html.indexOf('id="help-panel"'));
  const steps = [...panel.matchAll(/data-step="([^"]+)"/g)].map((m) => m[1]);
  const providers = [...panel.matchAll(/data-provider="([^"]+)"/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(steps, [
    "spotify",
    "discord",
    "twitch",
    "youtube",
    "finish",
  ]);
  assert.deepEqual(providers, steps.slice(0, -1));
  assert.match(panel, /data-help-link="twitch-token-generator"/);
  assert.match(panel, /name="YOUTUBE_API_KEY"[^>]*data-credential/);
  assert.match(panel, /name="YOUTUBE_LIVE_VIDEO"/);
  assert.match(panel, /What are API keys, tokens and IDs/);
  assert.match(panel, /Copy Server ID/);
  assert.match(panel, /not the Refresh Token or Client ID/);
  assert.match(panel, /Skip for Now/);
  assert.match(panel, /Do not choose OAuth Client ID or Service Account/);
  assert.match(panel, /Restart App/);
  for (const name of [
    "Connect, Disconnect, and Manage Services",
    "Discord Voice and Listening Without Double Audio",
    "Fallback Playlists and Continuous Playback",
    "Volume Normalization and Audio Crossfade",
    "Show the Song Queue in OBS",
  ]) {
    assert.ok(panel.includes(name), name);
  }
});

test("setup guide appears before services are configured and hides after setup", async () => {
  const connections = Object.fromEntries(["spotify", "discord", "twitch", "youtube"].map((service) => [service, { configured: false, enabled: true }]));
  const initial = { ...snapshot, serviceConnections: connections };
  const { element, publish } = openPlayer(Promise.resolve(initial));
  await tick();
  assert.equal(element("setup-shortcut").hidden, false);
  const opened = [];
  element("help-tab").click = () => opened.push("help");
  element("setup-heading").scrollIntoView = () => opened.push("wizard");
  element("open-setup-wizard").dispatchEvent(new Event("click"));
  assert.deepEqual(opened, ["help", "wizard"]);
  publish({ ...initial, serviceConnections: { ...connections, twitch: { configured: true, enabled: true } } });
  assert.equal(element("setup-shortcut").hidden, true);
});

test("wizard distinguishes skipped services, optional live chat, configuration errors and retryable failures", async () => {
  const { context } = openPlayer(Promise.resolve(snapshot));
  await tick();
  const summary = runInContext("setupServiceSummary", context);
  const view = { settings: {}, savedCredentials: {} };
  const state = { statuses: {} };
  assert.equal(summary(view, state, "discord").action, "setup");
  assert.match(summary(view, state, "discord").text, /Not set up/);
  view.savedCredentials.DISCORD_BOT_TOKEN = true;
  assert.match(summary(view, state, "discord").text, /Server ID needed/);
  view.settings.DISCORD_GUILD_ID = "123456789012345678";
  state.statuses.discord = "Connected";
  assert.equal(summary(view, state, "discord").action, null);
  view.savedCredentials.YOUTUBE_API_KEY = true;
  assert.match(summary(view, state, "youtube").text, /Live Chat optional/);
  view.settings.YOUTUBE_LIVE_VIDEO = "abcdefghijk";
  state.statuses.youtube = "Waiting for YouTube livestream chat";
  assert.equal(summary(view, state, "youtube").action, null);
  view.savedCredentials.TWITCH_OAUTH_TOKEN = true;
  view.settings.TWITCH_CHANNEL = "example";
  state.statuses.twitch = "Twitch token is invalid or expired.";
  assert.equal(summary(view, state, "twitch").action, "setup");
  state.statuses.twitch = "Could not start connection";
  assert.equal(summary(view, state, "twitch").action, "retry");
  state.serviceConnections = { twitch: { enabled: false } };
  assert.equal(summary(view, state, "twitch").action, "connect");
});

test("settings cards retain unique control IDs and distinct Discord voice configuration", () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const settings = html.slice(
    html.indexOf('id="settings-panel"'),
    html.indexOf('id="help-panel"'),
  );
  assert.match(
    settings,
    /<section aria-labelledby="discord-settings">[\s\S]*?name="DISCORD_BOT_TOKEN"[\s\S]*?<\/section>/,
  );
  assert.match(
    settings,
    /<section aria-labelledby="discord-voice-settings">[\s\S]*?name="DISCORD_VOICE_CHANNEL_ID"[\s\S]*?id="join-discord-voice"[\s\S]*?<\/section>/,
  );
  assert.match(settings, /settings-fields-compact/);
});
