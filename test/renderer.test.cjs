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
  let publish;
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
      ...actions,
    },
  });
  runInContext(source, context);
  runInContext(help, context);
  return { element, publish };
}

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
    ["start", "test", url],
    sample,
    ["stop", "test", url],
    ["start", "test", url],
    sample,
    ["stop", "test", url],
    ["advance", "test"],
  ]);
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
  assert.deepEqual(advances, [["first", "next"]]);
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
