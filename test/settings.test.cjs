const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { openSettings } = require("../src/settings.cjs");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "song-player-settings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from(value).reverse(),
    decryptStringAsync: async (value) => ({
      result: Buffer.from(value).reverse().toString(),
      shouldReEncrypt: false,
    }),
  };
  return {
    open: (name = "settings.json", env = {}) =>
      openSettings(
        join(directory, name),
        join(directory, ".env"),
        storage,
        env,
      ),
    file: (name) => join(directory, name),
    storage,
  };
}

test("playback shortcuts persist, normalize, reject duplicates, and clear", async (t) => {
  const { open } = await fixture(t);
  const settings = await open();
  assert.equal(settings.runtime().HOTKEY_PLAY_PAUSE, "Ctrl+Alt+P");
  assert.equal(settings.runtime().HOTKEY_NEXT, "Ctrl+Alt+Right");
  assert.equal(settings.runtime().HOTKEY_PREVIOUS, "Ctrl+Alt+Left");
  await settings.save({ settings: {
    HOTKEY_PLAY_PAUSE: "alt + control + p",
    HOTKEY_NEXT: "F10",
    HOTKEY_PREVIOUS: "MediaPreviousTrack",
  } });
  const reopened = await open();
  assert.equal(reopened.runtime().HOTKEY_PLAY_PAUSE, "Ctrl+Alt+P");
  assert.equal(reopened.runtime().HOTKEY_NEXT, "F10");
  assert.equal(reopened.runtime().HOTKEY_PREVIOUS, "MediaPreviousTrack");
  await assert.rejects(reopened.save({ settings: { HOTKEY_NEXT: "Alt+Ctrl+P" } }), /different shortcuts/);
  await assert.rejects(reopened.save({ settings: { HOTKEY_NEXT: "P" } }), /Choose a shortcut/);
  await reopened.save({ settings: { HOTKEY_NEXT: "" } });
  assert.equal((await open()).runtime().HOTKEY_NEXT, "");
});

test("upgrades preserve explicitly disabled bindings and supply defaults for older settings", async (t) => {
  const { open, file } = await fixture(t);
  await writeFile(file("settings.json"), JSON.stringify({
    version: 1, settings: {}, encryptedCredentials: "",
  }));
  const older = await open();
  assert.equal(older.runtime().HOTKEY_NEXT, "Ctrl+Alt+Right");
  await older.save({ settings: {
    HOTKEY_PLAY_PAUSE: "F9", HOTKEY_NEXT: "", HOTKEY_PREVIOUS: "",
  } });
  const reopened = await open();
  assert.equal(reopened.runtime().HOTKEY_PLAY_PAUSE, "F9");
  assert.equal(reopened.runtime().HOTKEY_NEXT, "");
  assert.equal(reopened.runtime().HOTKEY_PREVIOUS, "");
});

test("fresh settings start with defaults and require no credential store access", async (t) => {
  const { open, storage } = await fixture(t);
  const checkEncryption = t.mock.method(
    storage,
    "isAsyncEncryptionAvailable",
    async () => false,
  );
  const settings = await open();
  assert.equal(settings.runtime().QUEUE_LIMIT, 50);
  assert.equal(settings.runtime().REPLY_QUEUE_POSITION, "on");
  assert.equal(settings.runtime().QUEUE_SKIP, "inherit");
  assert.equal(settings.runtime().YOUTUBE_API_KEY, "");
  assert.equal(checkEncryption.mock.callCount(), 0);
  await assert.rejects(
    settings.save({ credentials: { YOUTUBE_API_KEY: "sample-key" } }),
    /encryption is unavailable/,
  );
  assert.equal((await open()).view().savedCredentials.YOUTUBE_API_KEY, false);
});

test("saved fallback playlists migrate, switch, and round-trip in settings backups", async (t) => {
  const { open, file } = await fixture(t);
  const youtube = "https://www.youtube.com/playlist?list=PLabcdefghijk";
  const spotify = "https://open.spotify.com/playlist/0123456789abcdefghijkl";
  await writeFile(
    file("settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        FALLBACK_PLAYLIST_URL: youtube + "&si=old",
        FALLBACK_PLAYLIST_SHUFFLE: "on",
      },
      encryptedCredentials: "",
    }),
  );
  const settings = await open();
  assert.deepEqual(settings.runtime().FALLBACK_PLAYLISTS, [
    { name: "", url: youtube },
  ]);
  assert.equal(settings.runtime().FALLBACK_PLAYLIST_URL, youtube);
  assert.equal(settings.runtime().FALLBACK_PLAYLIST_SHUFFLE, "on");

  const playlists = [
    { name: "YouTube", url: youtube },
    { name: "Spotify", url: spotify },
  ];
  await settings.save({
    settings: {
      FALLBACK_PLAYLISTS: playlists,
      FALLBACK_PLAYLIST_URL: spotify + "?si=tracking",
    },
  });
  const reopened = await open();
  assert.deepEqual(reopened.runtime().FALLBACK_PLAYLISTS, playlists);
  assert.equal(reopened.runtime().FALLBACK_PLAYLIST_URL, spotify);

  const backup = file("backup.json");
  await reopened.exportFile(backup, false);
  const restored = await open("restored.json");
  await restored.importFile(backup);
  assert.deepEqual(restored.runtime().FALLBACK_PLAYLISTS, playlists);
  assert.equal(restored.runtime().FALLBACK_PLAYLIST_URL, spotify);

  await assert.rejects(
    restored.save({
      settings: {
        FALLBACK_PLAYLISTS: [
          ...playlists,
          { name: "Duplicate", url: spotify + "?si=duplicate" },
        ],
      },
    }),
    /only once/,
  );
  await restored.save({ settings: { FALLBACK_PLAYLIST_URL: "" } });
  assert.equal(restored.runtime().FALLBACK_PLAYLIST_URL, "");
  assert.deepEqual(restored.runtime().FALLBACK_PLAYLISTS, playlists);
  await restored.save({ settings: { FALLBACK_PLAYLIST_URL: spotify } });
  await restored.save({ settings: { FALLBACK_PLAYLISTS: [playlists[0]] } });
  assert.equal(restored.runtime().FALLBACK_PLAYLIST_URL, "");
});

test("request preferences persist with a multiline artist blocklist", async (t) => {
  const { open } = await fixture(t);
  const settings = await open();
  await settings.save({
    settings: {
      AUTO_PLAY_REQUESTS: "on",
      REPLY_ALBUM: "on",
      REPLY_QUEUE_POSITION: "off",
      QUEUE_SKIP: "owners",
      REQUEST_SERVICE_AUDIUS: "off",
      EXPLICIT_REQUESTS: "require-flag",
      BLOCKED_ARTISTS: "  Artist A\r\n\r\nArtist B  ",
    },
  });
  const reopened = (await open()).runtime();
  assert.equal(reopened.AUTO_PLAY_REQUESTS, "on");
  assert.equal(reopened.REQUEST_SERVICE_AUDIUS, "off");
  assert.equal(reopened.REQUEST_SERVICE_APPLE_MUSIC, "on");
  await assert.rejects(
    settings.save({ settings: { REQUEST_SERVICE_AUDIUS: "invalid" } }),
    /Invalid request option/,
  );
  assert.equal(reopened.REPLY_ALBUM, "on");
  assert.equal(reopened.REPLY_QUEUE_POSITION, "off");
  assert.equal(reopened.QUEUE_SKIP, "owners");
  assert.equal(reopened.EXPLICIT_REQUESTS, "require-flag");
  assert.equal(reopened.BLOCKED_ARTISTS, "Artist A\nArtist B");
});

test("Twitch reward settings normalize selected IDs and encrypt the shared token", async (t) => {
  const { open, file } = await fixture(t);
  const settings = await open();
  const id = "1094f905-7651-45e3-9a9a-bb0f98b6848d";
  await settings.save({
    settings: {
      TWITCH_REWARDS_ENABLED: "on",
      TWITCH_REWARD_IDS: id.toUpperCase() + ",\n" + id,
    },
    credentials: { TWITCH_OAUTH_TOKEN: "rewardtoken123" },
  });
  const reopened = await open();
  assert.equal(reopened.runtime().TWITCH_REWARD_IDS, id);
  assert.equal(reopened.runtime().TWITCH_REWARDS_ENABLED, "on");
  assert.equal(reopened.runtime().TWITCH_OAUTH_TOKEN, "rewardtoken123");
  assert.equal(reopened.view().savedCredentials.TWITCH_OAUTH_TOKEN, true);
  assert.doesNotMatch(JSON.stringify(reopened.view()), /rewardtoken123/);
  assert.doesNotMatch(
    await readFile(file("settings.json"), "utf8"),
    /rewardtoken123/,
  );
  await assert.rejects(
    settings.save({ settings: { TWITCH_REWARD_IDS: "fake id" } }),
    /valid Twitch reward IDs/,
  );
});

test("legacy encrypted Twitch credentials migrate to a single token and can be cleared", async (t) => {
  const { open, file, storage } = await fixture(t);
  const legacy = JSON.stringify({
    TWITCH_OAUTH_TOKEN: "chatOnly",
    TWITCH_REWARD_TOKEN: "rewardOnly",
  });
  const encryptedCredentials = (
    await storage.encryptStringAsync(legacy)
  ).toString("base64");
  await writeFile(
    file("settings.json"),
    JSON.stringify({
      version: 1,
      settings: { TWITCH_REWARDS_ENABLED: "on", TWITCH_BOT_USERNAME: "oldBot" },
      encryptedCredentials,
    }),
  );
  const opened = await open();
  assert.equal(opened.runtime().TWITCH_OAUTH_TOKEN, "rewardOnly");
  assert.equal(opened.runtime().TWITCH_REWARD_TOKEN, undefined);
  assert.equal(opened.runtime().TWITCH_BOT_USERNAME, undefined);
  await opened.save({ credentials: { TWITCH_OAUTH_TOKEN: "" } });
  assert.equal((await open()).runtime().TWITCH_OAUTH_TOKEN, "");
});

test("Twitch role limits persist an exemption, a separate limit, and inheritance", async (t) => {
  const { open } = await fixture(t);
  const settings = await open();
  await settings.save({
    settings: {
      TWITCH_BROADCASTER_TRACK_LIMIT: "0",
      TWITCH_MOD_TRACK_LIMIT: "6",
    },
  });
  const values = (await open()).runtime();
  assert.deepEqual(
    [
      values.TWITCH_BROADCASTER_TRACK_LIMIT,
      values.TWITCH_MOD_TRACK_LIMIT,
      values.TWITCH_VIP_TRACK_LIMIT,
    ],
    [0, 6, ""],
  );
  await assert.rejects(
    settings.save({ settings: { TWITCH_VIP_TRACK_LIMIT: "-1" } }),
    /whole number from 0 to 100/,
  );
});

test("transition controls and chat shortcuts persist with bounds and collision checks", async (t) => {
  const { open } = await fixture(t);
  const settings = await open();
  await settings.save({
    settings: {
      AUDIO_CROSSFADE_SECONDS: "3",
      OBS_TRANSITION: "cut",
      OBS_TRANSITION_MS: "450",
      OBS_TRANSITION_HOLD: "5",
      CHAT_SHORTCUT_REMOVE: "",
      CHAT_SHORTCUT_SKIP: " ^NEXT ",
      YOUTUBE_QUEUE_COMMAND: "!tracks",
      REPLY_ORIGINAL_SERVICE: "off",
    },
  });
  const values = (await open()).runtime();
  assert.deepEqual(
    [
      values.AUDIO_CROSSFADE_SECONDS,
      values.OBS_TRANSITION,
      values.OBS_TRANSITION_MS,
      values.OBS_TRANSITION_HOLD,
      values.CHAT_SHORTCUT_REMOVE,
      values.CHAT_SHORTCUT_SKIP,
      values.YOUTUBE_QUEUE_COMMAND,
      values.REPLY_ORIGINAL_SERVICE,
    ],
    [3, "cut", 450, 5, "", "^next", "!tracks", "off"],
  );
  await assert.rejects(
    settings.save({ settings: { CHAT_SHORTCUT_BUMP: "^next" } }),
    /different name/,
  );
  await assert.rejects(
    settings.save({ settings: { AUDIO_CROSSFADE_SECONDS: "11" } }),
    /whole number/,
  );
});

test("overlay settings persist and reject invalid sizes, colors and toggles", async (t) => {
  const { open } = await fixture(t);
  const settings = await open();
  assert.equal(settings.runtime().OBS_METER, "off");
  await settings.save({
    settings: {
      OBS_ACCENT: "#42CAFE",
      OBS_OPACITY: "0",
      OBS_WIDTH: 800,
      OBS_METER: "on",
    },
  });
  const reopened = (await open()).runtime();
  assert.deepEqual(
    [
      reopened.OBS_ACCENT,
      reopened.OBS_OPACITY,
      reopened.OBS_WIDTH,
      reopened.OBS_METER,
    ],
    ["#42cafe", 0, 800, "on"],
  );
  await assert.rejects(
    settings.save({ settings: { OBS_TITLE_SIZE: "120" } }),
    /whole number/,
  );
  await assert.rejects(
    settings.save({ settings: { OBS_ACCENT: "transparent" } }),
    /overlay color/,
  );
  await assert.rejects(
    settings.save({ settings: { OBS_ARTWORK: "sometimes" } }),
    /overlay display option/,
  );
});

test("migrates supported .env settings once and exposes only credential presence", async (t) => {
  const { open, file } = await fixture(t);
  await writeFile(
    file(".env"),
    'TWITCH_OAUTH_TOKEN=sample-oauth-token\nTWITCH_CHANNEL="#Example"\nQUEUE_LIMIT=42\nIGNORED=example\n',
  );
  const settings = await open("settings.json", { QUEUE_LIMIT: "60" });
  assert.equal(settings.runtime().TWITCH_CHANNEL, "example");
  assert.equal(settings.runtime().TWITCH_OAUTH_TOKEN, "sample-oauth-token");
  assert.equal(settings.runtime().QUEUE_LIMIT, 60);
  assert.equal(settings.runtime().IGNORED, undefined);
  assert.equal(settings.view().savedCredentials.TWITCH_OAUTH_TOKEN, true);
  assert.doesNotMatch(JSON.stringify(settings.view()), /sample-oauth-token/);
  assert.doesNotMatch(
    await readFile(file("settings.json"), "utf8"),
    /sample-oauth-token/,
  );
  await settings.save({ credentials: { TWITCH_OAUTH_TOKEN: "" } });
  const reopened = await open("settings.json", { QUEUE_LIMIT: "10" });
  assert.equal(reopened.runtime().QUEUE_LIMIT, 60);
  assert.equal(reopened.runtime().TWITCH_OAUTH_TOKEN, "");
});

test("custom chat command names persist, restore defaults, and reject collisions", async (t) => {
  const { open, file } = await fixture(t);
  await writeFile(
    file("settings.json"),
    JSON.stringify({ version: 1, settings: {}, encryptedCredentials: "" }),
  );
  const settings = await open();
  assert.equal(settings.runtime().TWITCH_QUEUE_COMMAND, "!songqueue");
  assert.equal(settings.runtime().DISCORD_QUEUE_COMMAND, "songqueue");
  assert.equal(settings.runtime().DISCORD_REQUEST_COMMAND, "songrequest");
  await settings.save({
    settings: {
      TWITCH_QUEUE_COMMAND: " ^MusicQueue ",
      DISCORD_QUEUE_COMMAND: "/MusicQueue",
      DISCORD_REQUEST_COMMAND: "/SR",
    },
  });
  const reopened = await open();
  assert.equal(reopened.runtime().TWITCH_QUEUE_COMMAND, "^musicqueue");
  assert.equal(reopened.runtime().DISCORD_QUEUE_COMMAND, "musicqueue");
  assert.equal(reopened.runtime().DISCORD_REQUEST_COMMAND, "sr");
  await assert.rejects(
    reopened.save({ settings: { TWITCH_REQUEST_COMMAND: "^MUSICQUEUE" } }),
    /different names/,
  );
  await assert.rejects(
    reopened.save({ settings: { DISCORD_QUEUE_COMMAND: "/SR" } }),
    /different names/,
  );
  await assert.rejects(
    reopened.save({ settings: { DISCORD_REQUEST_COMMAND: "/MusicQueue" } }),
    /different names/,
  );
  await assert.rejects(
    reopened.save({ settings: { DISCORD_QUEUE_COMMAND: "/invalid name" } }),
    /1 to 32/,
  );
  await reopened.save({
    settings: {
      TWITCH_QUEUE_COMMAND: "",
      DISCORD_QUEUE_COMMAND: "",
      DISCORD_REQUEST_COMMAND: "",
    },
  });
  assert.equal(reopened.runtime().TWITCH_QUEUE_COMMAND, "!songqueue");
  assert.equal(reopened.runtime().DISCORD_QUEUE_COMMAND, "songqueue");
  assert.equal(reopened.runtime().DISCORD_REQUEST_COMMAND, "songrequest");
});

test("round-trips settings, preserves omitted credentials, and rejects invalid imports atomically", async (t) => {
  const { open, file } = await fixture(t);
  const original = await open();
  await original.save({
    settings: {
      QUEUE_LIMIT: "80",
      YOUTUBE_REGION_CODE: "ca",
      DISCORD_GUILD_ID: "123456789012345678",
    },
    credentials: { YOUTUBE_API_KEY: "sample-api-key" },
  });
  await original.exportFile(file("public.json"), false);
  await original.exportFile(file("private.json"), true);
  assert.doesNotMatch(
    await readFile(file("public.json"), "utf8"),
    /sample-api-key|credentials/,
  );
  const target = await open("target.json");
  await target.save({ credentials: { YOUTUBE_API_KEY: "target-key" } });
  await target.importFile(file("public.json"));
  assert.equal(target.runtime().QUEUE_LIMIT, 80);
  assert.equal(target.runtime().DISCORD_GUILD_ID, "123456789012345678");
  assert.equal(target.runtime().YOUTUBE_API_KEY, "target-key");
  await target.importFile(file("private.json"));
  assert.equal(
    (await open("target.json")).runtime().YOUTUBE_API_KEY,
    "sample-api-key",
  );
  assert.equal(target.runtime().YOUTUBE_REGION_CODE, "CA");
  const invalid = JSON.parse(await readFile(file("private.json"), "utf8"));
  invalid.settings.QUEUE_LIMIT = 0;
  invalid.credentials.YOUTUBE_API_KEY = "invalid-import-value";
  await writeFile(file("invalid.json"), JSON.stringify(invalid));
  await assert.rejects(target.importFile(file("invalid.json")), /QUEUE_LIMIT/);
  assert.equal(
    (await open("target.json")).runtime().YOUTUBE_API_KEY,
    "sample-api-key",
  );
  await assert.rejects(
    target.exportFile(file("target.json"), true),
    /separate JSON file/,
  );
});

test("Discord monitoring settings persist while OBS password remains protected", async (t) => {
  const { open, file } = await fixture(t);
  const settings = await open();
  await settings.save({
    settings: {
      DISCORD_MONITOR_USER_ID: "123456789012345678",
      DISCORD_MONITOR_OBS_INPUT: "Music",
      DISCORD_MONITOR_OBS_PORT: 4455,
    },
    credentials: { DISCORD_MONITOR_OBS_PASSWORD: "private-obs-password" },
  });
  const reopened = await open();
  assert.equal(
    reopened.runtime().DISCORD_MONITOR_USER_ID,
    "123456789012345678",
  );
  assert.equal(reopened.runtime().DISCORD_MONITOR_OBS_INPUT, "Music");
  assert.equal(
    reopened.runtime().DISCORD_MONITOR_OBS_PASSWORD,
    "private-obs-password",
  );
  assert.equal(
    reopened.view().savedCredentials.DISCORD_MONITOR_OBS_PASSWORD,
    true,
  );
  assert.doesNotMatch(
    await readFile(file("settings.json"), "utf8"),
    /private-obs-password/,
  );
  await assert.rejects(
    reopened.save({ settings: { DISCORD_MONITOR_USER_ID: "bad" } }),
    /Discord user ID/,
  );
});

test("service enable flags persist independently of saved credentials", async (t) => {
  const { open } = await fixture(t);
  const settings = await open();
  const flags = {
    TWITCH_CONNECTION_ENABLED: "off",
    DISCORD_CONNECTION_ENABLED: "off",
    YOUTUBE_CHAT_CONNECTION_ENABLED: "off",
    SPOTIFY_CONNECTION_ENABLED: "off",
  };
  for (const key of Object.keys(flags))
    assert.equal(settings.runtime()[key], "on");
  const credentials = {
    TWITCH_OAUTH_TOKEN: "test-token",
    DISCORD_BOT_TOKEN: "bot-token",
    YOUTUBE_API_KEY: "sample-key",
  };
  await settings.save({ settings: flags, credentials });
  const reopened = await open();
  for (const [key, value] of Object.entries({ ...flags, ...credentials }))
    assert.equal(reopened.runtime()[key], value);
  await reopened.save({
    settings: { DISCORD_CONNECTION_ENABLED: "on", QUEUE_LIMIT: 20 },
  });
  const resumed = (await open()).runtime();
  assert.equal(resumed.DISCORD_CONNECTION_ENABLED, "on");
  assert.equal(resumed.TWITCH_CONNECTION_ENABLED, "off");
  for (const [key, value] of Object.entries(credentials))
    assert.equal(resumed[key], value);
});
