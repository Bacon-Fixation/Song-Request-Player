const { discardBody } = require("./http-response.cjs");
const { serve } = require("./server.cjs");
const { displayTrackTitle } = require("./links.cjs");
const { safeAvatar, cspAvatarHosts } = require("./requester-avatar.cjs");

const overlayPort = 43828;
const overlayPath = "now-playing.html";
const overlayDefaults = {
  OBS_BACKGROUND: "#101a2b",
  OBS_TEXT: "#f6f8fc",
  OBS_ACCENT: "#80ead6",
  OBS_OPACITY: 94,
  OBS_WIDTH: 624,
  OBS_TITLE_SIZE: 28,
  OBS_CARD_PADDING: 16,
  OBS_CARD_RADIUS: 14,
  OBS_ARTWORK_SIZE: 96,
  OBS_AVATAR_SIZE: 24,
  OBS_PROGRESS_HEIGHT: 6,
  OBS_PROGRESS_DOT_SIZE: 12,
  OBS_ARTWORK: "on",
  OBS_REQUESTER_NAME: "on",
  OBS_REQUESTER_AVATAR: "on",
  OBS_PROGRESS: "on",
  OBS_PROGRESS_DOT: "on",
  OBS_METER: "off",
  OBS_ELAPSED: "on",
  OBS_DURATION: "on",
  OBS_VISUALIZATION: "off",
  OBS_TRANSITION: "crossfade",
  OBS_TRANSITION_MS: 320,
  OBS_TRANSITION_HOLD: 8,
};

const queueOverlayKeys = [
  "OBS_BACKGROUND",
  "OBS_TEXT",
  "OBS_ACCENT",
  "OBS_OPACITY",
  "OBS_WIDTH",
  "OBS_TITLE_SIZE",
  "OBS_CARD_PADDING",
  "OBS_CARD_RADIUS",
  "OBS_ARTWORK_SIZE",
  "OBS_AVATAR_SIZE",
  "OBS_ARTWORK",
  "OBS_REQUESTER_NAME",
  "OBS_REQUESTER_AVATAR",
  "OBS_TRANSITION",
  "OBS_TRANSITION_MS",
];
const queueOverlayKey = (key) => "OBS_QUEUE_" + key.slice(4);
const queueOverlayDefaults = {
  ...Object.fromEntries(
    queueOverlayKeys.map((key) => [queueOverlayKey(key), overlayDefaults[key]]),
  ),
  OBS_QUEUE_MAX_SONGS: 0,
  OBS_QUEUE_TRUNCATE_TITLES: "off",
  OBS_QUEUE_SHOW_HEADER: "on",
};

function soundCloudWaveformUrl(value) {
  if (typeof value !== "string" || value.length > 256) return;
  const url = URL.parse(value);
  if (
    url?.origin !== "https://wave.sndcdn.com" &&
    url?.origin !== "https://wis.sndcdn.com"
  )
    return;
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[\w-]+\.(json|png)$/.test(url.pathname)
  )
    return;
  return url.href;
}

async function loadTrackWaveform(url, fetcher, signal) {
  const response = await fetcher(url, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  });
  if (!response.ok) return discardBody(response);
  if (!response.body) return;
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 64 * 1024) return;
    chunks.push(chunk);
  }
  const { height, samples } = JSON.parse(
    Buffer.concat(chunks).toString("utf8"),
  );
  if (
    !Number.isFinite(height) ||
    height <= 0 ||
    !Array.isArray(samples) ||
    !samples.length ||
    !samples.every((value) => Number.isFinite(value) && value >= 0)
  )
    return;
  const bars = Math.min(samples.length, 96);
  const values = Array.from({ length: bars }, (_, index) => {
    const from = Math.floor((index * samples.length) / bars);
    const to = Math.floor(((index + 1) * samples.length) / bars);
    return Math.round(
      255 * Math.min(1, Math.max(...samples.slice(from, to)) / height),
    );
  });
  return { mode: "track-waveform", values };
}

function cleanTelemetry(data, provider) {
  if (!data || typeof data !== "object") return {};
  const sample = {};
  for (const name of ["elapsed", "duration"]) {
    if (Number.isFinite(data[name]) && data[name] >= 0 && data[name] <= 604800)
      sample[name] = data[name];
  }
  if (Number.isFinite(data.level) && data.level >= 0 && data.level <= 1)
    sample.level = data.level;
  const visual = data.visualization;
  const bands =
    visual?.mode === "spectrum" ? 28 : visual?.mode === "waveform" ? 64 : 0;
  if (
    bands &&
    Array.isArray(visual.values) &&
    visual.values.length === bands &&
    Array.from(visual.values).every(
      (value) => Number.isInteger(value) && value >= 0 && value <= 255,
    )
  ) {
    sample.visualization = { mode: visual.mode, values: visual.values };
  }
  if (
    provider === "soundcloud" &&
    typeof data.artwork === "string" &&
    data.artwork.length <= 2048
  ) {
    const url = URL.parse(data.artwork);
    if (
      url?.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      /^i\d+\.sndcdn\.com$/.test(url.hostname)
    )
      sample.artwork = url.href;
  }
  if (provider === "soundcloud") {
    const waveformUrl = soundCloudWaveformUrl(data.waveformUrl);
    if (waveformUrl) sample.waveformUrl = waveformUrl;
  }
  return sample;
}

function createOverlayPlayback(now = Date.now, fetcher = fetch) {
  let shown;

  function clear() {
    shown?.waveformRequest?.abort();
    shown = undefined;
  }

  return {
    start(entry) {
      if (shown?.entry === entry && shown.until === undefined) return;
      clear();
      shown = { entry, telemetry: {} };
    },
    stop(entry) {
      if (shown?.entry === entry && shown.until === undefined)
        shown.until = now() + 500;
    },
    queueChanged(
      current,
      previous,
      holdSeconds = overlayDefaults.OBS_TRANSITION_HOLD,
    ) {
      if (current === previous || !shown) return;
      if (!current) {
        clear();
      } else if (
        shown.entry.id === current.id &&
        shown.entry.track.url === current.track.url
      ) {
        shown.entry = current;
      } else if (
        holdSeconds > 0 &&
        !shown.transitioning &&
        (shown.until === undefined || shown.until > now())
      ) {
        shown.transitioning = true;
        shown.until = now() + holdSeconds * 1000;
      } else if (holdSeconds === 0) {
        clear();
      }
    },
    sample(entry, data) {
      if (shown?.entry === entry && shown.until === undefined) {
        const { waveformUrl, ...sample } = cleanTelemetry(
          data,
          entry.track.provider,
        );
        const playback = shown;
        Object.assign(playback.telemetry, sample);
        if (waveformUrl && playback.waveformUrl !== waveformUrl) {
          playback.waveformRequest?.abort();
          playback.waveformRequest = undefined;
          playback.waveformUrl = waveformUrl;
          playback.telemetry.trackWaveform = undefined;
          playback.telemetry.waveformImage = undefined;
          if (waveformUrl.endsWith(".png")) {
            playback.telemetry.waveformImage = waveformUrl;
          } else {
            const request = new AbortController();
            playback.waveformRequest = request;
            loadTrackWaveform(waveformUrl, fetcher, request.signal)
              .then((visualization) => {
                if (!request.signal.aborted)
                  playback.telemetry.trackWaveform = visualization;
              })
              .catch(() => {})
              .finally(() => {
                if (playback.waveformRequest === request)
                  playback.waveformRequest = undefined;
              });
          }
        }
      }
    },
    get() {
      if (shown?.until <= now()) clear();
      return shown;
    },
    clear,
  };
}

function overlayAppearance(settings) {
  return {
    background: settings.OBS_BACKGROUND,
    text: settings.OBS_TEXT,
    accent: settings.OBS_ACCENT,
    opacity: settings.OBS_OPACITY / 100,
    width: settings.OBS_WIDTH,
    titleSize: settings.OBS_TITLE_SIZE,
    padding: settings.OBS_CARD_PADDING,
    radius: settings.OBS_CARD_RADIUS,
    artworkSize: settings.OBS_ARTWORK_SIZE,
    avatarSize: settings.OBS_AVATAR_SIZE,
    progressHeight: settings.OBS_PROGRESS_HEIGHT,
    dotSize: settings.OBS_PROGRESS_DOT_SIZE,
    progressDot: settings.OBS_PROGRESS_DOT === "on",
    artwork: settings.OBS_ARTWORK === "on",
    meter: settings.OBS_METER === "on",
    elapsed: settings.OBS_ELAPSED === "on",
    duration: settings.OBS_DURATION === "on",
    transition: settings.OBS_TRANSITION,
    transitionMs: settings.OBS_TRANSITION_MS,
  };
}

async function serveOverlay(
  getPlaying,
  getSettings,
  port = overlayPort,
  getPending = () => [],
  audioRelay,
) {
  const server = await serve(
    {
      [overlayPath]: overlayPath,
      "now-playing.css": "now-playing.css",
      "now-playing.js": "now-playing.js",
      "song-queue.html": "song-queue.html",
      "song-queue.js": "song-queue.js",
      "song-queue.css": "song-queue.css",
      "stream-audio.html": "stream-audio.html",
      "stream-audio.js": "stream-audio.js",
      "stream-audio-worklet.js": "stream-audio-worklet.js",
    },
    () =>
      `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ws://127.0.0.1:${port}; img-src https://i.ytimg.com https://*.sndcdn.com ${cspAvatarHosts}; base-uri 'none'; frame-ancestors 'none'`,
    undefined,
    {
      port,
      prefix: "/obs/",
      upgrade: audioRelay?.upgrade,
      getSongQueue: () => {
        const saved = getSettings();
        const settings = Object.fromEntries(
          queueOverlayKeys.map((key) => [
            key,
            saved[queueOverlayKey(key)] ??
              queueOverlayDefaults[queueOverlayKey(key)],
          ]),
        );
        const appearance = overlayAppearance(settings);
        const limit =
          saved.OBS_QUEUE_MAX_SONGS ?? queueOverlayDefaults.OBS_QUEUE_MAX_SONGS;
        const pending = getPending();
        const shown = limit > 0 ? pending.slice(0, limit) : pending;
        return {
          appearance,
          showHeader:
            (saved.OBS_QUEUE_SHOW_HEADER ??
              queueOverlayDefaults.OBS_QUEUE_SHOW_HEADER) === "on",
          truncateTitles:
            (saved.OBS_QUEUE_TRUNCATE_TITLES ??
              queueOverlayDefaults.OBS_QUEUE_TRUNCATE_TITLES) === "on",
          entries: shown.map(({ id, track, requester }) => ({
            id,
            title: displayTrackTitle(track),
            requester:
              settings.OBS_REQUESTER_NAME === "on" ? requester.name : null,
            avatar:
              settings.OBS_REQUESTER_AVATAR === "on"
                ? safeAvatar(requester.source, requester.avatar)
                : null,
            artwork:
              appearance.artwork &&
              track.provider === "youtube" &&
              /^[\w-]{11}$/.test(track.mediaId ?? "")
                ? "https://i.ytimg.com/vi/" + track.mediaId + "/mqdefault.jpg"
                : null,
          })),
        };
      },
      getNowPlaying: () => {
        const playing = getPlaying();
        if (!playing) return null;
        const { entry, telemetry } = playing;
        const settings = getSettings();
        const appearance = overlayAppearance(settings);
        const { provider, mediaId } = entry.track;
        const thumbnail =
          provider === "youtube" &&
          typeof mediaId === "string" &&
          /^[\w-]{11}$/.test(mediaId)
            ? `https://i.ytimg.com/vi/${mediaId}/mqdefault.jpg`
            : telemetry?.artwork;
        const { elapsed, duration } = telemetry ?? {};
        const progress =
          settings.OBS_PROGRESS === "on" &&
          Number.isFinite(elapsed) &&
          duration > 0
            ? Math.min(elapsed / duration, 1)
            : null;
        return {
          id: entry.id,
          title: displayTrackTitle(entry.track),
          transitioning: playing.transitioning === true,
          requester:
            settings.OBS_REQUESTER_NAME === "on" ? entry.requester.name : null,
          avatar:
            settings.OBS_REQUESTER_AVATAR === "on"
              ? safeAvatar(
                  entry.requester.source,
                  playing.avatar ?? entry.requester.avatar,
                )
              : null,
          appearance,
          progress,
          artwork: appearance.artwork ? (thumbnail ?? null) : null,
          elapsed: appearance.elapsed ? (telemetry?.elapsed ?? null) : null,
          duration: appearance.duration ? telemetry?.duration || null : null,
          level: appearance.meter ? (telemetry?.level ?? null) : null,
          waveformImage:
            settings.OBS_VISUALIZATION === "waveform"
              ? (telemetry?.waveformImage ?? null)
              : null,
          visualization:
            telemetry?.visualization?.mode === settings.OBS_VISUALIZATION
              ? telemetry.visualization
              : settings.OBS_VISUALIZATION === "waveform"
                ? (telemetry?.trackWaveform ?? null)
                : null,
        };
      },
    },
  );
  return {
    url: server.base + overlayPath,
    queueUrl: server.base + "song-queue.html",
    audioUrl:
      audioRelay && server.base + "stream-audio.html#" + audioRelay.listenerKey,
    audioPublisher: audioRelay?.publisherUrl(server.origin),
    close: () => {
      audioRelay?.close();
      server.close();
    },
  };
}

module.exports = {
  serveOverlay,
  overlayPort,
  overlayDefaults,
  queueOverlayDefaults,
  queueOverlayKeys,
  queueOverlayKey,
  cleanTelemetry,
  createOverlayPlayback,
};
