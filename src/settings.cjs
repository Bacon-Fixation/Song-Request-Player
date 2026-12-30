const { connectionDefaults } = require("./service-connections.cjs");
const fs = require("node:fs/promises");
const { basename, dirname, join } = require("node:path");
const { protectedDataFiles, exportDestination } = require("./export-destination.cjs");
const { randomUUID } = require("node:crypto");
const { parseEnv } = require("node:util");
const { rewardIdPattern } = require("./twitch-rewards.cjs");
const { parseLiveVideo } = require("./youtube-live-chat.cjs");
const {
  overlayDefaults,
  queueOverlayDefaults,
  queueOverlayKeys,
  queueOverlayKey,
} = require("./obs-overlay.cjs");
const { requestServiceDefaults } = require("./requests.cjs");
const { requestDefaults } = require("./track-policy.cjs");
const {
  defaultTwitchQueueCommand,
  defaultDiscordQueueCommand,
  defaultDiscordRequestCommand,
  twitchCommandPattern,
  discordCommandPattern,
  queuePermissionOptions,
  queuePermissionDefaults,
  queueShortcutDefaults,
} = require("./chat-queue.cjs");

const { parsePlaylist } = require("./fallback-playlist.cjs");
const { hotkeyDefaults, normalizeHotkey, validateHotkeys } = require("./playback-hotkeys.cjs");

const playbackDefaults = {
  ...hotkeyDefaults,
  FALLBACK_PLAYLISTS: [],
  FALLBACK_PLAYLIST_URL: "",
  FALLBACK_PLAYLIST_SHUFFLE: "off",
  NORMALIZATION_TARGET_DB: -20,
  NORMALIZATION_MAX_BOOST_DB: 9,
  NORMALIZATION_MAX_CUT_DB: 18,
  NORMALIZATION_ATTACK_MS: 3,
  NORMALIZATION_RELEASE_MS: 150,
  NORMALIZATION_KNEE_DB: 0,
};

const defaults = {
  ...connectionDefaults,
  ...playbackDefaults,
  TWITCH_CHANNEL: "",
  TWITCH_REQUEST_COMMAND: "!sr",
  TWITCH_QUEUE_COMMAND: defaultTwitchQueueCommand,
  TWITCH_REWARDS_ENABLED: "off",
  TWITCH_REWARD_IDS: "",
  TWITCH_BROADCASTER_TRACK_LIMIT: "",
  TWITCH_MOD_TRACK_LIMIT: "",
  TWITCH_VIP_TRACK_LIMIT: "",
  DISCORD_GUILD_ID: "",
  DISCORD_CHANNEL_ID: "",
  DISCORD_VOICE_CHANNEL_ID: "",
  DISCORD_MONITOR_USER_ID: "",
  DISCORD_MONITOR_OBS_INPUT: "",
  DISCORD_MONITOR_OBS_PORT: 4455,
  HOST_MONITOR_MODE: "player",
  DISCORD_VOICE_CAPTURE_DEVICE: "",
  DISCORD_REQUEST_COMMAND: defaultDiscordRequestCommand,
  DISCORD_QUEUE_COMMAND: defaultDiscordQueueCommand,
  YOUTUBE_REGION_CODE: "US",
  YOUTUBE_PLAYBACK: "embed",
  YOUTUBE_MUSIC_ONLY: "off",
  YOUTUBE_LIVE_VIDEO: "",
  YOUTUBE_REQUEST_COMMAND: "!sr",
  YOUTUBE_QUEUE_COMMAND: "",
  SPOTIFY_CLIENT_ID: "",
  AUDIO_CROSSFADE_SECONDS: 0,
  QUEUE_LIMIT: 50,
  PER_VIEWER_LIMIT: 3,
  REQUEST_COOLDOWN_SECONDS: 15,
  ...overlayDefaults,
  ...queueOverlayDefaults,
  ...requestDefaults,
  ...requestServiceDefaults,
  ...queuePermissionDefaults,
  ...queueShortcutDefaults,
};
const credentialNames = [
  "TWITCH_OAUTH_TOKEN",
  "DISCORD_BOT_TOKEN",
  "DISCORD_MONITOR_OBS_PASSWORD",
  "YOUTUBE_API_KEY",
];
const legacyRewardToken = "TWITCH_REWARD_TOKEN";
const ranges = {
  DISCORD_MONITOR_OBS_PORT: [1, 65535],
  OBS_QUEUE_MAX_SONGS: [0, 500],
  NORMALIZATION_ATTACK_MS: [0, 1000],
  NORMALIZATION_RELEASE_MS: [0, 1000],
  NORMALIZATION_KNEE_DB: [0, 40],
  NORMALIZATION_TARGET_DB: [-35, -10],
  NORMALIZATION_MAX_BOOST_DB: [0, 18],
  NORMALIZATION_MAX_CUT_DB: [0, 30],
  AUDIO_CROSSFADE_SECONDS: [0, 10],
  OBS_TRANSITION_MS: [100, 2500],
  OBS_TRANSITION_HOLD: [0, 30],
  TWITCH_BROADCASTER_TRACK_LIMIT: [0, 100],
  TWITCH_MOD_TRACK_LIMIT: [0, 100],
  TWITCH_VIP_TRACK_LIMIT: [0, 100],
  QUEUE_LIMIT: [1, 500],
  PER_VIEWER_LIMIT: [1, 100],
  REQUEST_COOLDOWN_SECONDS: [0, 3600],
  OBS_OPACITY: [0, 100],
  OBS_WIDTH: [240, 1440],
  OBS_TITLE_SIZE: [16, 72],
  OBS_CARD_PADDING: [4, 48],
  OBS_CARD_RADIUS: [0, 48],
  OBS_ARTWORK_SIZE: [32, 240],
  OBS_AVATAR_SIZE: [16, 64],
  OBS_PROGRESS_HEIGHT: [2, 20],
  OBS_PROGRESS_DOT_SIZE: [6, 32],
};
const backupFormat = "song-request-player-settings";
const maxFileSize = 64 * 1024;

class CredentialUnlockError extends Error {
  constructor(cause) {
    super(
      "Could not unlock the saved credentials with this computer’s credential store.",
      { cause },
    );
  }
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePlaylists(raw) {
  if (!Array.isArray(raw)) throw new Error("Invalid saved fallback playlists.");
  const urls = new Set();
  return raw.map((entry) => {
    if (
      !record(entry) ||
      typeof entry.name !== "string" ||
      entry.name.length > 100 ||
      /[\u0000-\u001f\u007f]/.test(entry.name) ||
      typeof entry.url !== "string" ||
      entry.url.length > 512
    ) {
      throw new Error(
        "Enter a fallback playlist link and a name of up to 100 characters.",
      );
    }
    const { url } = parsePlaylist(entry.url.trim());
    if (urls.has(url))
      throw new Error("Save each fallback playlist link only once.");
    urls.add(url);
    return { name: entry.name.trim(), url };
  });
}

function normalize(values, names) {
  if (!record(values)) throw new Error("Invalid settings data.");
  const result = {};
  for (const name of names) {
    if (!Object.hasOwn(values, name)) continue;
    const raw = values[name];
    if (Object.hasOwn(hotkeyDefaults, name)) {
      result[name] = normalizeHotkey(raw);
      continue;
    }
    if (name === "FALLBACK_PLAYLISTS") {
      result[name] = normalizePlaylists(raw);
      continue;
    }
    const overlayName = queueOverlayKeys.some(
      (key) => queueOverlayKey(key) === name,
    )
      ? "OBS_" + name.slice("OBS_QUEUE_".length)
      : name;
    if (name === "TWITCH_REWARD_IDS") {
      if (typeof raw !== "string" || raw.length > 4096)
        throw new Error("Enter up to 50 Twitch reward IDs.");
      const ids = [
        ...new Set(
          raw
            .toLowerCase()
            .split(/[\s,]+/)
            .filter(Boolean),
        ),
      ];
      if (ids.length > 50 || ids.some((id) => !rewardIdPattern.test(id))) {
        throw new Error("Enter valid Twitch reward IDs, one per line.");
      }
      result[name] = ids.join("\n");
      continue;
    }
    if (name === "BLOCKED_ARTISTS") {
      if (
        typeof raw !== "string" ||
        raw.length > 4096 ||
        /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/.test(raw)
      ) {
        throw new Error(
          "Enter up to 4096 characters of artist names, one per line.",
        );
      }
      result[name] = raw
        .split(/\r\n?|\n/)
        .map((artist) => artist.trim())
        .filter(Boolean)
        .join("\n");
      continue;
    }
    if (
      (typeof raw !== "string" &&
        !(Object.hasOwn(ranges, overlayName) && typeof raw === "number")) ||
      String(raw).length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(String(raw))
    ) {
      throw new Error(`Invalid value for ${name}.`);
    }
    let value = String(raw).trim();
    if (
      Object.hasOwn(connectionDefaults, name) &&
      !["on", "off"].includes(value)
    )
      throw new Error("Choose On or Off for the service connection.");
    if (name === "HOST_MONITOR_MODE" && !["player", "obs"].includes(value))
      throw new Error("Choose a host monitoring mode.");
    if (
      name === "DISCORD_VOICE_CAPTURE_DEVICE" &&
      (value.length > 256 || /[:"]/.test(value))
    )
      throw new Error(
        "Enter a DirectShow recording device name up to 256 characters, without colons or quotes.",
      );
    if (
      name === "DISCORD_MONITOR_USER_ID" &&
      value &&
      !/^\d{17,20}$/.test(value)
    )
      throw new Error("Enter a valid Discord user ID.");
    if (
      name === "DISCORD_VOICE_CHANNEL_ID" &&
      value &&
      !/^\d{17,20}$/.test(value)
    )
      throw new Error("Enter a valid Discord voice channel ID.");
    if (name === "FALLBACK_PLAYLIST_SHUFFLE" && !["on", "off"].includes(value))
      throw new Error("Choose a fallback playlist order.");
    if (name === "FALLBACK_PLAYLIST_URL" && value)
      value = parsePlaylist(value).url;
    if (name === "TWITCH_REWARDS_ENABLED" && !["on", "off"].includes(value)) {
      throw new Error("Choose On or Off for Twitch reward requests.");
    }
    if (
      Object.hasOwn(queuePermissionOptions, name) &&
      !queuePermissionOptions[name].includes(value)
    ) {
      throw new Error(`Invalid queue permission for ${name}.`);
    }
    if (
      Object.hasOwn(requestDefaults, name) ||
      Object.hasOwn(requestServiceDefaults, name)
    ) {
      const choices =
        name === "EXPLICIT_REQUESTS"
          ? ["allow", "block", "require-flag"]
          : ["on", "off"];
      if (!choices.includes(value))
        throw new Error(`Invalid request option for ${name}.`);
    }
    if (Object.hasOwn(ranges, overlayName)) {
      const [min, max] = ranges[overlayName];
      if (value === "" && defaults[name] === "") {
        result[name] = "";
        continue;
      }
      const number = value === "" ? defaults[name] : Number(value);
      if (!Number.isInteger(number) || number < min || number > max) {
        throw new Error(
          `${name} must be a whole number from ${min} to ${max}.`,
        );
      }
      result[name] = number;
      continue;
    }
    if (name === "YOUTUBE_REGION_CODE") {
      value = (value || defaults[name]).toUpperCase();
      if (!/^[A-Z]{2}$/.test(value))
        throw new Error("YouTube region must be a two-letter country code.");
    }
    if (
      ["OBS_QUEUE_SHOW_HEADER", "OBS_QUEUE_TRUNCATE_TITLES"].includes(name) &&
      !["on", "off"].includes(value)
    ) {
      throw new Error("Choose On or Off for the Song Queue display option.");
    }
    if (Object.hasOwn(overlayDefaults, overlayName)) {
      if (["OBS_BACKGROUND", "OBS_TEXT", "OBS_ACCENT"].includes(overlayName)) {
        value = value.toLowerCase();
        if (!/^#[\da-f]{6}$/.test(value))
          throw new Error("Choose a six-digit overlay color.");
      } else if (overlayName === "OBS_TRANSITION") {
        if (!["cut", "crossfade"].includes(value))
          throw new Error("Choose Cut or Crossfade for the overlay.");
      } else if (name === "OBS_VISUALIZATION") {
        if (!["off", "spectrum", "waveform"].includes(value))
          throw new Error("Choose Spectrum, Waveform, or Off.");
      } else if (!["on", "off"].includes(value)) {
        throw new Error("Choose Show or Hide for the overlay display option.");
      }
    }
    if (name === "YOUTUBE_MUSIC_ONLY" && !["on", "off"].includes(value)) {
      throw new Error("Choose On or Off for YouTube Music Only.");
    }
    if (name === "YOUTUBE_PLAYBACK" && !["embed", "yt-dlp"].includes(value)) {
      throw new Error(
        "Choose Embedded Player or yt-dlp Audio for YouTube playback.",
      );
    }
    if (
      name === "SPOTIFY_CLIENT_ID" &&
      value &&
      !/^[a-f0-9]{32}$/i.test(value)
    ) {
      throw new Error(
        "Enter a valid Spotify Client ID from your developer dashboard.",
      );
    }
    if (name === "YOUTUBE_LIVE_VIDEO" && value) parseLiveVideo(value);
    if (
      name === "YOUTUBE_QUEUE_COMMAND" ||
      Object.hasOwn(queueShortcutDefaults, name)
    ) {
      value = value.toLowerCase();
      if (value && (value.length > 33 || !twitchCommandPattern.test(value))) {
        throw new Error(
          "Use a chat command such as !skip or ^next, or leave it blank.",
        );
      }
    }
    if (name === "YOUTUBE_REQUEST_COMMAND") {
      value = (value || defaults[name]).toLowerCase();
      if (!twitchCommandPattern.test(value))
        throw new Error("Use a YouTube request command such as !sr or ^song.");
    }
    if (name === "TWITCH_REQUEST_COMMAND" || name === "TWITCH_QUEUE_COMMAND") {
      value = (value || defaults[name]).toLowerCase();
      if (!twitchCommandPattern.test(value)) {
        throw new Error(
          `Use a Twitch ${name === "TWITCH_REQUEST_COMMAND" ? "request" : "queue"} command such as ${defaults[name]}.`,
        );
      }
    }
    if (
      name === "DISCORD_REQUEST_COMMAND" ||
      name === "DISCORD_QUEUE_COMMAND"
    ) {
      value = value.replace(/^\//, "").toLowerCase() || defaults[name];
      if (!discordCommandPattern.test(value)) {
        throw new Error(
          "Use a Discord command with 1 to 32 letters, numbers, hyphens, or underscores.",
        );
      }
    }
    if (name === "TWITCH_CHANNEL") value = value.toLowerCase();
    if (name === "TWITCH_CHANNEL") value = value.replace(/^#/, "");
    result[name] = value;
  }
  return result;
}

function mergeSettings(values, patch, names) {
  const normalized = normalize(patch, names);
  const next = { ...values, ...normalized };
  validateHotkeys(next);
  const active = next.FALLBACK_PLAYLIST_URL;
  if (
    active &&
    !next.FALLBACK_PLAYLISTS.some((entry) => entry.url === active)
  ) {
    if (!Object.hasOwn(normalized, "FALLBACK_PLAYLIST_URL")) {
      next.FALLBACK_PLAYLIST_URL = "";
    } else if (Object.hasOwn(normalized, "FALLBACK_PLAYLISTS")) {
      throw new Error("Choose a saved playlist for fallback playback.");
    } else {
      // Older settings and backups store only the active URL.
      next.FALLBACK_PLAYLISTS = [
        ...next.FALLBACK_PLAYLISTS,
        { name: "", url: active },
      ];
    }
  }
  if (next.TWITCH_REQUEST_COMMAND === next.TWITCH_QUEUE_COMMAND) {
    throw new Error(
      "The Twitch request and queue commands must have different names.",
    );
  }
  if (
    next.YOUTUBE_QUEUE_COMMAND &&
    next.YOUTUBE_QUEUE_COMMAND === next.YOUTUBE_REQUEST_COMMAND
  ) {
    throw new Error(
      "The YouTube request and queue commands must have different names.",
    );
  }
  const shortcuts = Object.keys(queueShortcutDefaults)
    .map((key) => next[key])
    .filter(Boolean);
  if (new Set(shortcuts).size !== shortcuts.length)
    throw new Error("Use a different name for each queue shortcut.");
  if (next.DISCORD_REQUEST_COMMAND === next.DISCORD_QUEUE_COMMAND) {
    throw new Error(
      "The Discord request and queue commands must have different names.",
    );
  }
  return next;
}

function normalizeCredentials(raw, values) {
  const normalized = normalize(raw, [...credentialNames, legacyRewardToken]);
  const rewardToken = normalized[legacyRewardToken];
  delete normalized[legacyRewardToken];
  // Keep reward intake working when upgrading an enabled split-token setup.
  if (
    rewardToken &&
    (values.TWITCH_REWARDS_ENABLED === "on" || !normalized.TWITCH_OAUTH_TOKEN)
  ) {
    normalized.TWITCH_OAUTH_TOKEN = rewardToken;
  }
  return normalized;
}

async function readSettingsFile(file) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > maxFileSize)
    throw new Error("Choose a settings file smaller than 64 KB.");
  const content = await fs.readFile(file, "utf8");
  if (Buffer.byteLength(content) > maxFileSize)
    throw new Error("Choose a settings file smaller than 64 KB.");
  return content.replace(/^\uFEFF/, "");
}

function parseJson(content) {
  try {
    return JSON.parse(content);
  } catch {
    throw new Error("The file does not contain valid settings JSON.");
  }
}

async function writeJson(file, data) {
  const content = JSON.stringify(data, null, 2) + "\n";
  if (Buffer.byteLength(content) > maxFileSize)
    throw new Error("The settings exceed the 64 KB file limit.");
  const temporary = join(dirname(file), `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function openSettings(
  file,
  legacyFile,
  safeStorage,
  environment = process.env,
) {
  const names = Object.keys(defaults);
  let values = { ...defaults };
  let credentials = {};

  async function save(patch) {
    if (!record(patch)) throw new Error("Invalid settings data.");
    const nextValues = mergeSettings(values, patch.settings ?? {}, names);
    const nextCredentials = {
      ...credentials,
      ...normalizeCredentials(patch.credentials ?? {}, nextValues),
    };
    let nextEncrypted = "";
    if (Object.values(nextCredentials).some(Boolean)) {
      if (!(await safeStorage.isAsyncEncryptionAvailable()))
        throw new Error(
          "Credential encryption is unavailable on this computer.",
        );
      nextEncrypted = (
        await safeStorage.encryptStringAsync(JSON.stringify(nextCredentials))
      ).toString("base64");
    }
    await writeJson(file, {
      version: 1,
      settings: nextValues,
      encryptedCredentials: nextEncrypted,
    });
    values = nextValues;
    credentials = nextCredentials;
    return view();
  }

  function runtime() {
    return {
      ...values,
      ...Object.fromEntries(
        credentialNames.map((name) => [name, credentials[name] || ""]),
      ),
    };
  }
  function view() {
    return {
      settings: { ...values },
      savedCredentials: Object.fromEntries(
        credentialNames.map((name) => [name, Boolean(credentials[name])]),
      ),
    };
  }

  let content;
  try {
    content = await readSettingsFile(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (content !== undefined) {
    const stored = parseJson(content);
    if (
      stored?.version !== 1 ||
      !record(stored.settings) ||
      typeof stored.encryptedCredentials !== "string"
    ) {
      throw new Error("The local settings file has an unsupported format.");
    }
    const migrated = { ...stored.settings };
    for (const key of queueOverlayKeys) {
      const queueKey = queueOverlayKey(key);
      if (!Object.hasOwn(migrated, queueKey) && Object.hasOwn(migrated, key))
        migrated[queueKey] = migrated[key];
    }
    values = mergeSettings(values, migrated, names);
    const encrypted = stored.encryptedCredentials;
    if (encrypted) {
      let decoded;
      try {
        decoded = await safeStorage.decryptStringAsync(
          Buffer.from(encrypted, "base64"),
        );
        credentials = normalizeCredentials(parseJson(decoded.result), values);
      } catch (error) {
        throw new CredentialUnlockError(error);
      }
      if (decoded.shouldReEncrypt) await save({});
    }
  } else {
    let old = {};
    try {
      old = parseEnv(await readSettingsFile(legacyFile));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const legacy = { ...old, ...environment };
    await save({ settings: legacy, credentials: legacy });
  }

  async function importFile(source) {
    const content = await readSettingsFile(source);
    if (basename(source).toLowerCase() === ".env") {
      const legacy = parseEnv(content);
      if (
        ![...names, ...credentialNames, legacyRewardToken].some((name) =>
          Object.hasOwn(legacy, name),
        )
      ) {
        throw new Error(
          "No Song Request Player settings were found in this .env file.",
        );
      }
      return save({ settings: legacy, credentials: legacy });
    }
    const backup = parseJson(content);
    if (
      backup?.format !== backupFormat ||
      backup.version !== 1 ||
      !record(backup.settings) ||
      (Object.hasOwn(backup, "credentials") && !record(backup.credentials))
    ) {
      throw new Error(
        "Choose a Song Request Player settings export or a legacy .env file.",
      );
    }
    return save(backup);
  }

  async function exportFile(destination, includeCredentials) {
    const target = await exportDestination(destination,
      [file, ...protectedDataFiles(dirname(file))],
      "Choose a separate JSON file for the settings export.");
    const backup = { format: backupFormat, version: 1, settings: values };
    if (includeCredentials) {
      backup.credentials = Object.fromEntries(
        credentialNames.map((name) => [name, credentials[name] || ""]),
      );
    }
    await writeJson(target, backup);
  }

  return { runtime, view, save, importFile, exportFile };
}

module.exports = {
  writeJson,
  playbackDefaults,
  CredentialUnlockError,
  openSettings,
};
