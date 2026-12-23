const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { EventEmitter } = require("node:events");
const { PassThrough, Transform, pipeline } = require("node:stream");

async function checkFfmpeg(signal) {
  try {
    const { stdout } = await promisify(execFile)(
      "ffmpeg",
      ["-hide_banner", "-encoders"],
      {
        windowsHide: true,
        timeout: 5000,
        signal,
      },
    );
    if (/\blibopus\b/.test(stdout)) return;
  } catch {
    signal.throwIfAborted();
  }
  throw new Error("Discord voice needs FFmpeg with libopus on PATH.");
}

function createPcmGain(getGain, rampFrames = 480) {
  let gain = getGain();
  let remainder = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _encoding, callback) {
      const input = remainder.length
        ? Buffer.concat([remainder, chunk])
        : chunk;
      const length = input.length - (input.length % 4);
      remainder = Buffer.from(input.subarray(length));
      const output = Buffer.allocUnsafe(length);
      const target = Math.max(0, Math.min(1, getGain()));
      const step = (target - gain) / Math.max(1, rampFrames);
      for (let i = 0; i < length; i += 4) {
        gain =
          step > 0
            ? Math.min(target, gain + step)
            : Math.max(target, gain + step);
        output.writeInt16LE(Math.round(input.readInt16LE(i) * gain), i);
        output.writeInt16LE(Math.round(input.readInt16LE(i + 2) * gain), i + 2);
      }
      callback(null, output);
    },
  });
}

function encodeOpus(input, getGain) {
  const common = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  const decoder = spawn(
    "ffmpeg",
    [
      ...common,
      ...input,
      "-map",
      "0:a:0",
      "-ac",
      "2",
      "-ar",
      "48000",
      "-c:a",
      "pcm_s16le",
      "-flush_packets",
      "1",
      "-f",
      "s16le",
      "pipe:1",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const encoder = spawn(
    "ffmpeg",
    [
      ...common,
      "-f",
      "s16le",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-probesize",
      "32",
      "-analyzeduration",
      "0",
      "-i",
      "pipe:0",
      "-c:a",
      "libopus",
      "-application",
      "audio",
      "-frame_duration",
      "20",
      "-b:a",
      "96k",
      "-page_duration",
      "20000",
      "-flush_packets",
      "1",
      "-f",
      "ogg",
      "pipe:1",
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const handle = new EventEmitter();
  handle.stdout = encoder.stdout;
  handle.stderr = new PassThrough();
  const gain = createPcmGain(getGain);
  let killed = false;
  handle.kill = () => {
    if (killed) return;
    killed = true;
    gain.destroy();
    decoder.kill();
    encoder.kill();
  };
  let started = 0;
  let closed = 0;
  let exitCode = 0;
  for (const child of [decoder, encoder]) {
    child.stderr.pipe(handle.stderr, { end: false });
    child.once("spawn", () => {
      if (++started === 2 && !killed) handle.emit("spawn");
    });
    child.once("error", (error) => {
      if (!killed) handle.emit("error", error);
      handle.kill();
    });
    child.once("close", (code) => {
      if (code !== 0) {
        exitCode = code ?? 1;
        if (!killed) handle.kill();
      }
      if (++closed === 2) {
        handle.stderr.end();
        handle.emit("close", exitCode);
      }
    });
  }
  pipeline(decoder.stdout, gain, encoder.stdin, (error) => {
    if (error && !killed) {
      exitCode = 1;
      handle.kill();
    }
  });
  return handle;
}

function encodeAudio(file, elapsed, getGain = () => 1) {
  return encodeOpus(
    [
      "-protocol_whitelist",
      "file,pipe",
      "-ss",
      elapsed.toFixed(3),
      "-re",
      "-i",
      file,
    ],
    getGain,
  );
}

function encodeCapture(device, getGain = () => 1) {
  return encodeOpus(
    [
      "-f",
      "dshow",
      "-thread_queue_size",
      "256",
      "-audio_buffer_size",
      "120",
      "-probesize",
      "32768",
      "-analyzeduration",
      "1000000",
      "-i",
      "audio=" + device,
    ],
    getGain,
  );
}

function createDiscordVoice({
  getChannel,
  resolveAudio,
  publish,
  captureDevice,
  loadVoice = () => require("@discordjs/voice"),
  checkEncoder = checkFfmpeg,
  encode = encodeAudio,
  capture = encodeCapture,
  now = () => performance.now(),
  audioTimeoutMs = 15_000,
  initialVolume = 65,
  initialTrim = 75,
}) {
  let session;
  let playback;
  let status = "Not joined";
  let volume = initialVolume;
  let trim = initialTrim;
  const getGain = () => {
    // The dedicated cable already contains the player's volume-adjusted audio.
    // Apply master gain to external-only playback, not twice to app playback.
    const master = captureDevice && playback && volume !== 0 ? 1 : volume / 100;
    return (master * trim) / 100;
  };

  function report(message) {
    if (status === message) return;
    status = message;
    publish();
  }

  function stopAudio(current) {
    current.audioAttempt = undefined;
    clearTimeout(current.audioTimer);
    current.audioTimer = undefined;
    current.audioState = undefined;
    const encoder = current.encoder;
    current.encoder = undefined;
    current.player?.stop(true);
    encoder?.kill();
  }

  function leave(message = "Not joined") {
    const current = session;
    session = undefined;
    if (current) {
      current.abort.abort();
      clearTimeout(current.reconnectTimer);
      stopAudio(current);
      if (
        current.connection &&
        current.connection.state.status !==
          current.voice.VoiceConnectionStatus.Destroyed
      ) {
        current.connection.destroy();
      }
    }
    report(message);
  }

  function play(current) {
    if (!current?.ready) return;
    const channel = "#" + current.channelName;
    if (captureDevice) {
      report("Opening the configured recording device for " + channel);
      try {
        startEncoder(
          current,
          capture(captureDevice, getGain),
          "Relaying the OBS recording device to " + channel,
          "Discord could not read the recording device. Check its saved DirectShow name.",
        );
      } catch {
        report("Discord could not open the configured recording device.");
      }
      return;
    }
    const selected = playback;
    const attempt = {};
    current.audioAttempt = attempt;
    if (!selected) {
      report("Joined " + channel);
      return;
    }
    report("Preparing audio for " + channel);
    Promise.resolve()
      .then(() => resolveAudio(selected.entry))
      .then((file) => {
        if (session !== current || current.audioAttempt !== attempt) return;
        if (!file) {
          report("Joined " + channel + ". This source has no Discord audio.");
          return;
        }
        const elapsed = selected.elapsed + (now() - selected.started) / 1000;
        startEncoder(
          current,
          encode(file, Math.max(0, elapsed), getGain),
          "Playing in " + channel,
          "Discord could not play this track.",
        );
      })
      .catch(() => {
        if (session === current && current.audioAttempt === attempt) {
          report("Discord could not prepare audio for this track.");
        }
      });
  }

  // Never expose FFmpeg stderr verbatim: it can contain paths and source URLs.
  function encoderHint(stderr) {
    if (
      /could not find audio|could not enumerate|could not find.*device|device not found/i.test(
        stderr,
      )
    ) {
      return "Recording device not found. Check the saved DirectShow name.";
    }
    if (
      /access is denied|permission denied|device or resource busy|could not run graph|could not set audio/i.test(
        stderr,
      )
    ) {
      return "Audio input is unavailable or busy. Check device access and Windows audio settings.";
    }
    if (/matches no streams|does not contain any stream/i.test(stderr))
      return "The source has no readable audio stream.";
    if (/no such file|error opening input|invalid data found/i.test(stderr))
      return "FFmpeg could not open or decode the audio source.";
    return "";
  }

  function startEncoder(current, encoder, success, error) {
    current.encoder = encoder;
    const audioState = { encoder, success, error, played: false, stderr: "" };
    current.audioState = audioState;
    const active = () =>
      session === current && current.audioState === audioState;
    const failure = (detail = "") => {
      if (!active()) return;
      const hint = encoderHint(audioState.stderr);
      stopAudio(current);
      report(error + (hint || detail ? " " + (hint || detail) : ""));
    };
    audioState.failure = failure;
    audioState.waitForAudio = () => {
      clearTimeout(current.audioTimer);
      current.audioTimer = setTimeout(
        () => failure("No playable audio arrived from FFmpeg."),
        audioTimeoutMs,
      );
      current.audioTimer.unref?.();
    };
    encoder.stderr?.on("data", (chunk) => {
      if (active())
        audioState.stderr = (audioState.stderr + String(chunk)).slice(-4096);
    });
    encoder.once("error", () => failure("FFmpeg could not start."));
    // close, unlike exit, waits for stderr and stdout to finish draining.
    encoder.once("close", (code) => {
      if (code !== 0 || captureDevice) failure("The audio encoder stopped.");
    });
    audioState.waitForAudio();
    encoder.once("spawn", () => {
      if (!active()) return;
      try {
        const resource = current.voice.createAudioResource(encoder.stdout, {
          inputType: current.voice.StreamType.OggOpus,
          metadata: encoder,
        });
        report("Buffering audio for #" + current.channelName);
        current.player.play(resource);
      } catch {
        failure("Discord could not create the audio resource.");
      }
    });
  }

  async function join() {
    if (session) return;
    const current = { abort: new AbortController(), ready: false };
    session = current;
    report("Joining Discord voice…");
    try {
      const channel = await getChannel();
      if (session !== current) return;
      let voice;
      try {
        voice = loadVoice();
      } catch {
        throw new Error(
          "Discord voice dependencies are unavailable. Reinstall the app or run npm ci from source.",
        );
      }
      await checkEncoder(current.abort.signal);
      if (session !== current) return;
      current.voice = voice;
      current.channelName = channel.name;
      current.channelId = channel.id;
      const { VoiceConnectionStatus: states } = voice;
      const connection = voice.joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guildId,
        adapterCreator: channel.guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: false,
      });
      current.connection = connection;
      const player = voice.createAudioPlayer();
      current.player = player;
      player.on("error", (error) => {
        if (session !== current || error.resource?.metadata !== current.encoder)
          return;
        current.audioState?.failure("Discord rejected the audio stream.");
      });
      player.on("stateChange", (previous, next) => {
        const audio = current.audioState;
        if (session !== current || !audio) return;
        const states = voice.AudioPlayerStatus;
        if (
          next.status === states.Playing &&
          next.resource?.metadata === audio.encoder
        ) {
          clearTimeout(current.audioTimer);
          current.audioTimer = undefined;
          audio.played = true;
          report(audio.success);
        } else if (
          next.status === states.Buffering &&
          next.resource?.metadata === audio.encoder
        ) {
          audio.waitForAudio();
          report("Buffering audio for #" + current.channelName);
        } else if (
          next.status === states.Idle &&
          previous.resource?.metadata === audio.encoder
        ) {
          if (captureDevice || !audio.played)
            audio.failure("The audio stream ended unexpectedly.");
          else {
            stopAudio(current);
            report(
              "Joined #" +
                current.channelName +
                ". Waiting for the next track.",
            );
          }
        }
      });
      connection.on("error", () => {
        if (session === current) leave("Discord voice connection failed.");
      });
      connection.on("stateChange", (_previous, next) => {
        if (session !== current) return;
        if (next.status === states.Destroyed) {
          leave("Discord voice disconnected.");
        } else if (next.status === states.Ready && current.reconnectTimer) {
          clearTimeout(current.reconnectTimer);
          current.reconnectTimer = undefined;
          current.ready = true;
          play(current);
        } else if (next.status !== states.Ready && current.ready) {
          current.ready = false;
          stopAudio(current);
          report("Reconnecting to Discord voice…");
          current.reconnectTimer = setTimeout(() => {
            if (session === current)
              leave("Discord voice disconnected. Join again to resume.");
          }, 10_000);
          current.reconnectTimer.unref();
        }
      });
      connection.subscribe(player);
      try {
        await voice.entersState(
          connection,
          states.Ready,
          AbortSignal.any([current.abort.signal, AbortSignal.timeout(15_000)]),
        );
      } catch {
        throw new Error(
          "Discord voice did not connect. Check the channel and bot permissions.",
        );
      }
      if (session !== current) return;
      current.ready = true;
      play(current);
    } catch (error) {
      if (session === current) {
        leave();
        throw error;
      }
    }
  }

  function stop() {
    playback = undefined;
    if (captureDevice) return;
    if (session) {
      stopAudio(session);
      play(session);
    }
  }

  return {
    join,
    leave,
    stop,
    setVolume(value, discordTrim) {
      if (Number.isInteger(value) && value >= 0 && value <= 100) volume = value;
      if (
        Number.isInteger(discordTrim) &&
        discordTrim >= 0 &&
        discordTrim <= 100
      )
        trim = discordTrim;
    },
    channelChanged(channelId) {
      if (
        session &&
        (channelId === undefined ||
          (session.connection && session.channelId !== channelId))
      ) {
        leave("The bot left the selected voice channel. Join again to resume.");
      }
    },
    start(entry, elapsed) {
      if (
        playback?.entry.id === entry.id &&
        playback.entry.track.url === entry.track.url
      )
        return;
      playback = {
        entry,
        elapsed: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : 0,
        started: now(),
      };
      if (session && !captureDevice) {
        stopAudio(session);
        play(session);
      }
    },
    trackChanged(entry) {
      if (
        playback &&
        (entry?.id !== playback.entry.id ||
          entry.track.url !== playback.entry.track.url)
      )
        stop();
    },
    view: () => ({
      status,
      active: Boolean(session),
      transmitting: Boolean(
        session?.ready && session.audioState?.played && !session.audioTimer,
      ),
    }),
  };
}

function discordVoiceConfigured(config) {
  return Boolean(
    config.DISCORD_BOT_TOKEN?.trim() &&
    /^\d{17,20}$/.test(config.DISCORD_GUILD_ID ?? "") &&
    /^\d{17,20}$/.test(config.DISCORD_VOICE_CHANNEL_ID ?? ""),
  );
}

module.exports = {
  createDiscordVoice,
  encodeAudio,
  createPcmGain,
  discordVoiceConfigured,
};
