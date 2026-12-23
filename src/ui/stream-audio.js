"use strict";

const streamPacketBytes = 8192;

function connectObsAudio(url, receive, reset) {
  let socket;
  let retry;
  let closed = false;

  function connect() {
    socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", ({ data }) => receive(data));
    socket.addEventListener("close", () => {
      reset();
      if (!closed) retry = setTimeout(connect, 1500);
    });
  }

  connect();
  return {
    send(data) {
      if (
        socket.readyState === WebSocket.OPEN &&
        socket.bufferedAmount < streamPacketBytes * 4
      ) {
        socket.send(data);
      }
    },
    close() {
      closed = true;
      clearTimeout(retry);
      socket.close();
    },
  };
}

function createStreamAudioOutput(context, publisherUrl, onChange) {
  if (publisherUrl && context.sampleRate !== 48000)
    throw new Error("OBS stream audio requires 48 kHz.");
  const host = context.createGain();
  const stream = context.createGain();
  host.connect(context.destination);
  let listening = false;
  let muted = false;
  let discordMuted = false;
  let paired = false;
  let closed = false;
  let failed = false;
  let socket;
  let bufferingTimer;

  function mute(value) {
    if (value && !listening) return;
    if (muted === value) return;
    muted = value;
    applyHostGain();
    onChange();
  }

  function applyHostGain() {
    host.gain.setTargetAtTime(
      muted || discordMuted ? 0 : 1,
      context.currentTime,
      0.015,
    );
  }
  function muteDiscord(value) {
    if (discordMuted === value) return;
    discordMuted = value;
    applyHostGain();
  }

  function readiness(value) {
    if (listening === value) return;
    listening = value;
    onChange();
  }

  function reset() {
    clearTimeout(bufferingTimer);
    bufferingTimer = undefined;
    paired = false;
    readiness(false);
  }

  if (publisherUrl)
    context.audioWorklet
      .addModule("stream-audio-worklet.js")
      .then(() => {
        if (closed) return;
        const tap = new AudioWorkletNode(context, "stream-audio-capture", {
          channelCount: 2,
          channelCountMode: "explicit",
          channelInterpretation: "speakers",
        });
        stream.connect(tap);
        // The worklet sends samples through its message port and outputs silence.
        tap.connect(context.destination);
        socket = connectObsAudio(
          publisherUrl,
          (message) => {
            if (message === "paired") paired = true;
            else if (message === "playing" && paired) {
              clearTimeout(bufferingTimer);
              bufferingTimer = undefined;
              readiness(true);
            } else if (
              message === "buffering" &&
              listening &&
              !bufferingTimer
            ) {
              bufferingTimer = setTimeout(() => {
                bufferingTimer = undefined;
                readiness(false);
              }, 1500);
            } else if (message === "reset") reset();
          },
          reset,
        );
        tap.port.onmessage = ({ data }) => {
          if (paired) socket.send(data);
        };
      })
      .catch(() => {
        failed = true;
        if (!closed) onChange();
      });
  return {
    host,
    stream,
    mute,
    muteDiscord,
    stop() {
      closed = true;
      reset();
      socket?.close();
    },
    state: () => ({ listening, muted, discordMuted, failed }),
  };
}

async function startStreamAudioReceiver(key) {
  const context = new AudioContext({ sampleRate: 48000 });
  const resume = () => {
    void context.resume().catch(() => {});
  };
  document.addEventListener("click", resume, { once: true });
  await context.audioWorklet.addModule("stream-audio-worklet.js");
  const playback = new AudioWorkletNode(context, "stream-audio-playback", {
    numberOfInputs: 0,
    outputChannelCount: [2],
  });
  playback.connect(context.destination);
  await context.resume();
  document.removeEventListener("click", resume);
  const url = new URL("/obs/audio-relay", location.origin);
  url.protocol = "ws:";
  url.searchParams.set("role", "listener");
  url.searchParams.set("key", key);
  const reset = () => playback.port.postMessage("reset");
  const socket = connectObsAudio(
    url.href,
    (message) => {
      if (message === "reset") reset();
      else if (
        message instanceof ArrayBuffer &&
        message.byteLength === streamPacketBytes
      ) {
        playback.port.postMessage(message, [message]);
      }
    },
    reset,
  );
  playback.port.onmessage = ({ data }) => socket.send(data);
  window.addEventListener(
    "pagehide",
    () => {
      socket.close();
      void context.close();
    },
    { once: true },
  );
}

if (
  document.getElementById("stream-audio-receiver") &&
  /^[a-f\d]{48}$/.test(location.hash.slice(1))
) {
  void startStreamAudioReceiver(location.hash.slice(1)).catch((error) => {
    console.warn("Could not start OBS stream audio:", error.name);
  });
}
