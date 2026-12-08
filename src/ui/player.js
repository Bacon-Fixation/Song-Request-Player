const parentOrigin = new URLSearchParams(location.search).get("parent");
const host = document.getElementById("player");
let controller;
let volume;

function report(status, message) {
  parent.postMessage({ type: "status", status, message }, parentOrigin);
}

function telemetry(sample) {
  parent.postMessage({ type: "telemetry", sample }, parentOrigin);
}

function script(url, onError) {
  const tag = document.createElement("script");
  tag.src = url;
  tag.addEventListener("error", onError);
  document.head.append(tag);
  return tag;
}

function providerFrame(url, title) {
  const frame = document.createElement("iframe");
  frame.title = title;
  frame.allow = "autoplay; fullscreen";
  frame.src = url.href;
  host.replaceChildren(frame);
  return frame;
}

function youtube(trackUrl) {
  const video = document.createElement("youtube-video");
  video.config = { origin: location.origin };
  video.controls = true;
  video.playsInline = true;
  video.volume = volume / 100;
  controller = {
    volume: (value) => {
      video.volume = value / 100;
    },
    play: () =>
      video
        .play()
        .catch(() =>
          report(
            "error",
            "YouTube could not start playback. Use the visible play button to retry.",
          ),
        ),
    pause: () => video.pause(),
  };
  video.addEventListener(
    "loadedmetadata",
    () => {
      video.api?.addEventListener("onAutoplayBlocked", () =>
        report(
          "error",
          "YouTube blocked autoplay. Use the visible play button to continue.",
        ),
      );
      controller.play();
    },
    { once: true },
  );
  video.addEventListener("playing", () => report("playing"));
  for (const event of [
    "loadedmetadata",
    "timeupdate",
    "durationchange",
    "seeked",
  ]) {
    video.addEventListener(event, () =>
      telemetry({ elapsed: video.currentTime, duration: video.duration }),
    );
  }
  video.addEventListener("pause", () => report("paused"));
  video.addEventListener("ended", () => report("ended"));
  video.addEventListener("error", () => {
    const code = video.error?.code;
    if (code === 101 || code === 150) report("embedding-blocked");
    else
      report(
        "error",
        code
          ? `YouTube could not play this video (error ${code}).`
          : "YouTube could not play this video.",
      );
  });
  video.src = trackUrl;
  host.replaceChildren(video);
}

function audius(id) {
  if (typeof id !== "string" || !/^[a-z0-9]{1,32}$/i.test(id)) {
    report("error", "This Audius request has an invalid track ID.");
    return;
  }
  const audio = document.createElement("audio");
  audio.controls = true;
  audio.volume = volume / 100;
  controller = {
    volume: (value) => {
      audio.volume = value / 100;
    },
    play: () =>
      audio
        .play()
        .catch(() =>
          report(
            "error",
            "Audius playback could not start. Use the audio controls to retry.",
          ),
        ),
    pause: () => audio.pause(),
  };
  for (const [event, status] of [
    ["playing", "playing"],
    ["pause", "paused"],
    ["ended", "ended"],
  ]) {
    audio.addEventListener(event, () => report(status));
  }
  for (const event of [
    "loadedmetadata",
    "timeupdate",
    "durationchange",
    "seeked",
  ]) {
    audio.addEventListener(event, () =>
      telemetry({ elapsed: audio.currentTime, duration: audio.duration }),
    );
  }
  audio.addEventListener("error", () =>
    report("error", "Audius could not stream this track. Retry or skip it."),
  );
  audio.src = `https://api.audius.co/v1/tracks/${id}/stream?app_name=SongRequestPlayer`;
  host.replaceChildren(audio);
  controller.play();
}

function soundcloud(trackUrl) {
  const url = new URL("https://w.soundcloud.com/player/");
  url.search = new URLSearchParams({
    url: trackUrl,
    show_reposts: "false",
    show_teaser: "false",
  });
  const api = script("https://w.soundcloud.com/player/api.js", () =>
    report("error", "The SoundCloud player could not load."),
  );
  api.addEventListener("load", () => {
    const widget = SC.Widget(providerFrame(url, "SoundCloud track player"));
    const events = SC.Widget.Events;
    function reportTrackDetails() {
      widget.getDuration((ms) => {
        if (Number.isFinite(ms) && ms > 0) telemetry({ duration: ms / 1000 });
      });
      widget.getCurrentSound((sound) => {
        if (!sound) return;
        telemetry({
          artwork: sound.artwork_url,
          waveformUrl: sound.waveform_url,
          ...(Number.isFinite(sound.duration) && sound.duration > 0
            ? { duration: sound.duration / 1000 }
            : {}),
        });
      });
    }
    widget.bind(events.READY, () => {
      reportTrackDetails();
      controller = {
        volume: (value) => widget.setVolume(value),
        play: () => widget.play(),
        pause: () => widget.pause(),
      };
      controller.volume(volume);
      controller.play();
    });
    widget.bind(events.PLAY, () => {
      report("playing");
      reportTrackDetails();
      widget.getPosition((ms) => {
        if (Number.isFinite(ms) && ms >= 0) telemetry({ elapsed: ms / 1000 });
      });
    });
    for (const event of [events.PLAY_PROGRESS, events.SEEK]) {
      widget.bind(event, ({ currentPosition }) =>
        telemetry({ elapsed: currentPosition / 1000 }),
      );
    }
    widget.bind(events.PAUSE, () => report("paused"));
    widget.bind(events.FINISH, () => report("ended"));
    widget.bind(events.ERROR, () =>
      report(
        "error",
        "SoundCloud could not play this track. Try a public track that allows embedding.",
      ),
    );
  });
}

let loaded = false;
window.addEventListener("message", ({ source, origin, data }) => {
  if (source !== parent || origin !== parentOrigin || !data) return;
  if (data.type === "load" && !loaded) {
    loaded = true;
    volume = data.volume;
    if (data.track.provider === "youtube") youtube(data.track.url);
    if (data.track.provider === "soundcloud") soundcloud(data.track.url);
    if (data.track.provider === "audius") audius(data.track.mediaId);
  }
  if (data.type === "volume") {
    volume = data.value;
    controller?.volume(volume);
  }
  if (data.type === "play") controller?.play();
  if (data.type === "pause") controller?.pause();
});
if (/^http:\/\/127\.0\.0\.1:\d+$/.test(parentOrigin || ""))
  parent.postMessage({ type: "ready" }, parentOrigin);
