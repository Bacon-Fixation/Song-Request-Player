const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");
const {
  createDiscordVoice,
  createPcmGain,
  encodeAudio,
  discordVoiceConfigured,
} = require("../src/discord-voice.cjs");

const states = {
  Ready: "ready",
  Destroyed: "destroyed",
  Disconnected: "disconnected",
};
const entry = (id, provider = "local") => ({
  id,
  track: { provider, url: id },
});

function fixture(options = {}) {
  const connection = new EventEmitter();
  connection.state = { status: states.Ready };
  connection.move = (status) => {
    const previous = connection.state;
    connection.state = { status };
    connection.emit("stateChange", previous, connection.state);
  };
  connection.destroy = () => connection.move(states.Destroyed);
  const player = new EventEmitter();
  const played = [];
  player.state = { status: "idle" };
  player.move = (status, resource) => {
    const previous = player.state;
    player.state = { status, resource };
    player.emit("stateChange", previous, player.state);
  };
  player.play = (resource) => {
    played.push(resource);
    player.move("buffering", resource);
    if (!options.manualPlayback) player.move("playing", resource);
  };
  player.stop = () => {
    player.state = { status: "idle" };
  };
  connection.subscribe = (subscribed) => assert.equal(subscribed, player);
  const adapterCreator = () => {};
  const audio = [];
  let clock = 0;
  const voice = createDiscordVoice({
    getChannel: async () => ({
      id: "voice",
      name: "music",
      guildId: "guild",
      guild: { voiceAdapterCreator: adapterCreator },
    }),
    resolveAudio: (track) =>
      track.track.provider === "local" ? track.id + ".mp3" : undefined,
    publish() {},
    checkEncoder: async () => {},
    now: () => clock,
    encode(file, elapsed, gain) {
      const process = new EventEmitter();
      process.stdout = {};
      process.stderr = new EventEmitter();
      process.kill = () => {
        process.killed = true;
      };
      audio.push({ file, elapsed, process, gain });
      queueMicrotask(() => process.emit("spawn"));
      return process;
    },
    loadVoice: () => ({
      VoiceConnectionStatus: states,
      AudioPlayerStatus: {
        Idle: "idle",
        Buffering: "buffering",
        Playing: "playing",
      },
      joinVoiceChannel: (settings) => {
        assert.deepEqual(settings, {
          channelId: "voice",
          guildId: "guild",
          adapterCreator,
          selfDeaf: true,
          selfMute: false,
        });
        return connection;
      },
      createAudioPlayer: () => player,
      createAudioResource: (stream, settings) => ({ stream, ...settings }),
      StreamType: { OggOpus: "ogg/opus" },
      entersState: async () => {},
    }),
    ...options,
  });
  return {
    voice,
    connection,
    player,
    played,
    audio,
    setClock: (ms) => {
      clock = ms;
    },
  };
}

test("Discord voice joins the current song in progress, resumes after pause, and stops on skip", async () => {
  const { voice, played, audio, setClock } = fixture();
  const song = entry("first");
  voice.start(song, 12);
  setClock(3000);
  await voice.join();
  await tick();
  assert.equal(audio[0].file, "first.mp3");
  assert.equal(audio[0].elapsed, 15);
  assert.equal(played[0].inputType, "ogg/opus");
  assert.match(voice.view().status, /Playing in #music/);
  voice.stop();
  assert.equal(audio[0].process.killed, true);
  voice.start(song, 18);
  await tick();
  assert.equal(audio[1].elapsed, 18);
  voice.trackChanged(entry("another"));
  assert.equal(audio[1].process.killed, true);
  voice.start(entry("embedded", "youtube"));
  await tick();
  assert.equal(audio.length, 2);
  assert.match(voice.view().status, /source has no Discord audio/);
  voice.leave();
  assert.equal(voice.view().active, false);
});

test("leaving cancels stale audio and stops transmission if the bot is moved", async () => {
  const pending = Promise.withResolvers();
  const { voice, connection, played, audio } = fixture({
    resolveAudio: (track) =>
      track.id === "slow" ? pending.promise : "next.mp3",
  });
  await voice.join();
  voice.start(entry("slow"));
  await tick();
  voice.start(entry("next"));
  pending.resolve("slow.mp3");
  await tick();
  assert.deepEqual(
    audio.map(({ file }) => file),
    ["next.mp3"],
  );
  assert.equal(played.length, 1);
  connection.move(states.Disconnected);
  assert.equal(audio[0].process.killed, true);
  connection.move(states.Ready);
  await tick();
  assert.equal(played.length, 2);
  voice.channelChanged("another-voice-channel");
  assert.equal(audio[1].process.killed, true);
  assert.equal(connection.state.status, states.Destroyed);
  assert.equal(voice.view().active, false);
});

test("leaving during channel lookup cancels the pending join", async () => {
  const pending = Promise.withResolvers();
  const { voice } = fixture({
    getChannel: () => pending.promise,
    loadVoice: () => assert.fail("A cancelled join must not connect"),
  });
  const joining = voice.join();
  voice.leave();
  pending.resolve({});
  await joining;
  assert.deepEqual(voice.view(), {
    active: false,
    status: "Not joined",
    transmitting: false,
  });
});

test("the all-modes recording feed keeps sending external audio without queue playback events", async () => {
  const encoder = new EventEmitter();
  encoder.stdout = {};
  encoder.kill = () => {
    encoder.killed = true;
  };
  const { voice, played } = fixture({
    captureDevice: "CABLE Output",
    capture(device) {
      assert.equal(device, "CABLE Output");
      queueMicrotask(() => encoder.emit("spawn"));
      return encoder;
    },
    resolveAudio: () => assert.fail("The relay should use the cable directly"),
  });
  await voice.join();
  await tick();
  voice.start(entry("embedded", "youtube"));
  voice.stop();
  voice.trackChanged(entry("external", "spotify"));
  assert.equal(played.length, 1);
  assert.equal(encoder.killed, undefined);
  assert.match(voice.view().status, /Relaying the OBS recording device/);
  voice.leave();
  assert.equal(encoder.killed, true);
});

test("saved player volume and Discord trim multiply and update the existing encoder", async () => {
  const { voice, audio } = fixture({ initialVolume: 20, initialTrim: 50 });
  voice.start(entry("first"), 0);
  await voice.join();
  await tick();
  assert.equal(audio[0].gain(), 0.1);
  voice.setVolume(40, undefined);
  assert.equal(audio[0].gain(), 0.2);
  voice.setVolume(undefined, 25);
  assert.equal(audio[0].gain(), 0.1);
  voice.setVolume(0, undefined);
  assert.equal(audio[0].gain(), 0);
  voice.setVolume(110, -1);
  assert.equal(audio[0].gain(), 0);
  assert.equal(audio.length, 1);
  assert.equal(audio[0].process.killed, undefined);
  voice.leave();
});

test("cable uses Discord trim without applying player-controlled input volume twice", async () => {
  const encoder = new EventEmitter();
  encoder.stdout = {};
  encoder.kill = () => {};
  let gain;
  const { voice } = fixture({
    captureDevice: "CABLE Output",
    initialVolume: 20,
    initialTrim: 50,
    capture(_device, getGain) {
      gain = getGain;
      queueMicrotask(() => encoder.emit("spawn"));
      return encoder;
    },
  });
  await voice.join();
  assert.equal(gain(), 0.1); // external playback
  voice.start(entry("embedded", "youtube"));
  assert.equal(gain(), 0.5); // cable already receives 20% player output
  voice.setVolume(0, undefined);
  assert.equal(gain(), 0);
  voice.setVolume(20, 30);
  assert.equal(gain(), 0.3);
  voice.stop();
  assert.equal(gain(), 0.06);
  voice.leave();
});

test("status waits for actual player playback and reports failures without exposing source paths", async () => {
  const { voice, audio, player, played } = fixture({ manualPlayback: true });
  voice.start(entry("first"), 0);
  await voice.join();
  await tick();
  assert.match(voice.view().status, /Buffering/);
  assert.equal(voice.view().transmitting, false);
  player.move("playing", played[0]);
  assert.match(voice.view().status, /Playing/);
  assert.equal(voice.view().transmitting, true);
  audio[0].process.stderr.emit(
    "data",
    "Error opening input C:\\private\\music.mp3",
  );
  audio[0].process.emit("close", 1);
  assert.match(voice.view().status, /could not open or decode/);
  assert.doesNotMatch(voice.view().status, /private|music.mp3/);
  assert.equal(voice.view().transmitting, false);
  voice.leave();
});

test("PCM gain preserves stereo frames and applies live attenuation and mute", async () => {
  let gain = 0.5;
  const stream = createPcmGain(() => gain, 1);
  const samples = Buffer.alloc(8);
  [20000, -20000, 10000, -10000].forEach((v, i) =>
    samples.writeInt16LE(v, i * 2),
  );
  const result = [];
  stream.on("data", (chunk) => result.push(chunk));
  stream.write(samples.subarray(0, 3));
  stream.write(samples.subarray(3));
  gain = 0;
  stream.end(samples);
  await require("node:events").once(stream, "end");
  const output = Buffer.concat(result);
  assert.deepEqual(
    Array.from({ length: output.length / 2 }, (_, i) =>
      output.readInt16LE(i * 2),
    ),
    [10000, -10000, 5000, -5000, 0, 0, 0, 0],
  );
});

test(
  "real FFmpeg Opus output attenuates a synthetic tone and mutes it at zero",
  { timeout: 15_000 },
  async (t) => {
    const { spawnSync, execFileSync } = require("node:child_process");
    const { mkdtempSync, rmSync } = require("node:fs");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    const probe = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (probe.status !== 0 || !/libopus/.test(probe.stdout))
      return t.skip("FFmpeg with libopus not installed");
    const directory = mkdtempSync(join(tmpdir(), "srp-opus-test-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const input = join(directory, "tone.wav");
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.4",
      "-ac",
      "2",
      "-ar",
      "48000",
      input,
    ]);
    async function rms(gain) {
      const encoder = encodeAudio(input, 0, () => gain);
      const output = [];
      encoder.stdout.on("data", (bytes) => output.push(bytes));
      encoder.stderr.resume();
      const code = await new Promise((resolve, reject) => {
        encoder.once("close", resolve);
        encoder.once("error", reject);
      });
      assert.equal(code, 0);
      const pcm = execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-f",
          "ogg",
          "-i",
          "pipe:0",
          "-f",
          "s16le",
          "-c:a",
          "pcm_s16le",
          "pipe:1",
        ],
        { input: Buffer.concat(output) },
      );
      let power = 0;
      for (let i = 0; i < pcm.length; i += 2) power += pcm.readInt16LE(i) ** 2;
      return Math.sqrt(power / (pcm.length / 2));
    }
    const full = await rms(1);
    const quiet = await rms(0.2);
    const muted = await rms(0);
    assert.ok(full > 100);
    assert.ok(quiet / full > 0.17 && quiet / full < 0.23);
    assert.equal(muted, 0);
  },
);

test("Discord voice controls require saved credentials, server ID and voice channel ID", () => {
  const config = {
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_GUILD_ID: "123456789012345678",
    DISCORD_VOICE_CHANNEL_ID: "234567890123456789",
  };
  assert.equal(discordVoiceConfigured(config), true);
  for (const key of Object.keys(config)) {
    assert.equal(discordVoiceConfigured({ ...config, [key]: "" }), false);
  }
  assert.equal(
    discordVoiceConfigured({ ...config, DISCORD_GUILD_ID: "invalid" }),
    false,
  );
  assert.equal(
    discordVoiceConfigured({ ...config, DISCORD_VOICE_CHANNEL_ID: "invalid" }),
    false,
  );
});
