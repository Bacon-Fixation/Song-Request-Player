"use strict";

const card = document.querySelector(".track");
const title = document.getElementById("track-title");
const requester = document.getElementById("track-requester");
const requesterLabel = document.getElementById("requester-label");
const avatar = document.getElementById("requester-avatar");
const artwork = document.getElementById("track-artwork");
const timing = document.getElementById("track-timing");
const time = document.getElementById("track-time");
const progress = document.getElementById("track-progress");
const progressWrap = document.getElementById("track-progress-wrap");
const progressDot = document.getElementById("track-progress-dot");
const meter = document.getElementById("track-meter");
const level = document.getElementById("track-level");
const canvas = document.getElementById("track-visualization");
const waveformImage = document.getElementById("track-waveform-image");
let appearanceKey;
let lastTrackId;
let lastSuccessfulPoll = 0;
let outgoing;

const imageSources = new Map();
for (const image of [artwork, avatar, waveformImage]) {
  image.addEventListener("load", () => {
    image.hidden = !imageSources.get(image);
  });
  image.addEventListener("error", () => {
    image.hidden = true;
  });
}

function updateImage(image, url) {
  if (imageSources.get(image) === url) return;
  imageSources.set(image, url);
  image.hidden = true;
  if (url) image.src = url;
  else image.removeAttribute("src");
}

function clock(seconds) {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const remainder = String(whole % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${remainder}`;
}

function drawVisualization(visualization, accent) {
  canvas.hidden = !visualization;
  if (!visualization) return;
  const context = canvas.getContext("2d");
  if (!context) return;
  const { width, height } = canvas;
  const { mode, values } = visualization;
  context.clearRect(0, 0, width, height);
  if (mode === "track-waveform") {
    context.fillStyle = accent;
    const step = width / values.length;
    values.forEach((value, index) => {
      const barHeight = 2 + (value / 255) * (height - 2);
      context.fillRect(
        index * step,
        (height - barHeight) / 2,
        step * 0.78,
        barHeight,
      );
    });
  } else if (mode === "spectrum") {
    context.fillStyle = accent;
    const step = width / values.length;
    values.forEach((value, index) => {
      const barHeight = 2 + (value / 255) * (height - 2);
      context.fillRect(
        index * step,
        height - barHeight,
        step * 0.78,
        barHeight,
      );
    });
  } else {
    context.strokeStyle = accent;
    context.lineWidth = 3;
    context.lineJoin = "round";
    context.beginPath();
    values.forEach((value, index) => {
      const x = 2 + (index / (values.length - 1)) * (width - 4);
      const y = height / 2 - ((value - 128) / 127) * (height / 2 - 3);
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.stroke();
  }
}

function blendOutgoing(duration) {
  outgoing?.remove();
  const layer = card.cloneNode(true);
  const snapshot = layer.querySelector("canvas");
  if (!canvas.hidden) snapshot.getContext("2d")?.drawImage(canvas, 0, 0);
  for (const element of layer.querySelectorAll("[id]"))
    element.removeAttribute("id");
  layer.style.setProperty(
    "max-width",
    `${card.getBoundingClientRect().width}px`,
  );
  layer.style.setProperty("--transition-duration", `${duration ?? 320}ms`);
  layer.classList.add("track-outgoing");
  layer.setAttribute("aria-hidden", "true");
  layer.addEventListener(
    "animationend",
    () => {
      layer.remove();
      if (outgoing === layer) outgoing = undefined;
    },
    { once: true },
  );
  card.after(layer);
  outgoing = layer;
}

function showTrack(track) {
  if (track) {
    if (lastTrackId !== undefined && track.id !== lastTrackId) {
      if (track.appearance.transition === "cut") {
        outgoing?.remove();
        outgoing = undefined;
      } else blendOutgoing(track.appearance.transitionMs);
    }
    lastTrackId = track.id;
    render(track);
  } else {
    if (lastTrackId !== undefined) {
      for (const image of [artwork, avatar, waveformImage])
        updateImage(image, null);
      drawVisualization(null);
    }
    lastTrackId = undefined;
    outgoing?.remove();
    outgoing = undefined;
  }
  card.hidden = !track;
}

function render(track) {
  const style = track.appearance;
  const key = JSON.stringify(style);
  if (key !== appearanceKey) {
    appearanceKey = key;
    const alpha = Math.round(style.opacity * 255)
      .toString(16)
      .padStart(2, "0");
    card.style.setProperty("--background", style.background + alpha);
    card.style.setProperty("--text", style.text);
    card.style.setProperty("--accent", style.accent);
    card.style.setProperty("--width", `${style.width}px`);
    card.style.setProperty("--title-size", `${style.titleSize}px`);
    for (const [variable, value] of Object.entries({
      padding: style.padding,
      radius: style.radius,
      "artwork-size": style.artworkSize,
      "avatar-size": style.avatarSize,
      "progress-height": style.progressHeight,
      "dot-size": style.dotSize,
    }))
      card.style.setProperty("--" + variable, `${value}px`);
  }
  title.textContent = track.title;
  requesterLabel.hidden = requester.hidden = !track.requester;
  requester.textContent = track.requester ?? "";
  updateImage(artwork, track.artwork);
  updateImage(avatar, track.avatar);
  const { elapsed, duration } = track;
  const showClock = elapsed !== null || duration !== null;
  const showProgress = Number.isFinite(track.progress);
  timing.hidden = !showClock && !showProgress;
  time.hidden = !showClock;
  time.textContent =
    elapsed !== null && duration !== null
      ? `${clock(elapsed)} / ${clock(duration)}`
      : elapsed !== null
        ? `${clock(elapsed)} elapsed`
        : duration !== null
          ? `${clock(duration)} total`
          : "";
  progressWrap.hidden = !showProgress;
  progressDot.hidden = !showProgress || !style.progressDot;
  if (showProgress) {
    progress.value = track.progress;
    progressWrap.style.setProperty("--progress", `${track.progress * 100}%`);
  }
  meter.hidden = track.level === null;
  if (!meter.hidden) level.value = track.level;
  updateImage(waveformImage, track.waveformImage);
  drawVisualization(track.visualization, style.accent);
}

async function refresh() {
  let delay = 500;
  try {
    const response = await fetch("now-playing.json", {
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Overlay data unavailable");
    }
    const track = await response.json();
    showTrack(track);
    lastSuccessfulPoll = Date.now();
    if (track?.transitioning) delay = 250;
    else if (
      track?.visualization &&
      track.visualization.mode !== "track-waveform"
    )
      delay = 60;
    else if (track && track.level !== null) delay = 125;
  } catch {
    if (Date.now() - lastSuccessfulPoll >= 8000) showTrack(null);
  } finally {
    setTimeout(refresh, delay);
  }
}

refresh();
