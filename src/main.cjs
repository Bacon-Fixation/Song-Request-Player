const {
  connectionFlags,
  connectionEnabled,
  connectionConfigured,
} = require("./service-connections.cjs");
const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  safeStorage,
  session,
  shell,
} = require("electron");
const { createHotkeys, hotkeyDefaults } = require("./playback-hotkeys.cjs");
const {
  existsSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  statSync,
  writeFileSync,
} = require("node:fs");
const { basename, dirname, extname, isAbsolute, join } = require("node:path");
const { pathToFileURL, fileURLToPath } = require("node:url");
const { parseTrack, displayTrackTitle } = require("./links.cjs");
const { localAudioId, playbackUrl, currentPlayback: matchPlayback } = require("./playback-identity.cjs");
const { RequestQueue } = require("./queue.cjs");
const { saveQueueFile, readQueueFile } = require("./queue-backup.cjs");
const { protectedDataFiles } = require("./export-destination.cjs");
const { listTwitchRewards } = require("./twitch-rewards.cjs");
const { createChatConnections } = require("./chat.cjs");
const {
  createDiscordVoice,
  discordVoiceConfigured,
} = require("./discord-voice.cjs");
const { createDiscordObsMonitor } = require("./discord-obs-monitor.cjs");
const { createObsAudioRelay, readKey } = require("./obs-audio-relay.cjs");
const { createYouTube } = require("./youtube.cjs");
const { createRequests, enabledRequestServices } = require("./requests.cjs");
const { requestDefaults } = require("./track-policy.cjs");
const { serve, audioTypes } = require("./server.cjs");
const {
  serveOverlay,
  overlayPort,
  overlayDefaults,
  queueOverlayDefaults,
  createOverlayPlayback,
} = require("./obs-overlay.cjs");
const {
  createRequesterAvatarLookup,
  safeAvatar,
  cspAvatarHosts,
} = require("./requester-avatar.cjs");
const { queuePermissionDefaults } = require("./chat-queue.cjs");
const { createFallbackPlaylist } = require("./fallback-playlist.cjs");
const {
  CredentialUnlockError,
  openSettings,
  playbackDefaults,
  writeJson,
} = require("./settings.cjs");
const {
  createYouTubeAudio,
  clearAbandonedYouTubeAudio,
} = require("./youtube-audio.cjs");
const {
  stageWindowsTools,
  ytVersion,
  nodeVersion,
} = require("./windows-youtube-tools.cjs");
const { createSpotify, playlistUrl, redirectUri } = require("./spotify.cjs");
const { spotifySessionStore } = require("./spotify-session.cjs");

const helpLinks = {
  spotify: "https://developer.spotify.com/dashboard",
  "spotify-quota":
    "https://developer.spotify.com/documentation/web-api/concepts/quota-modes",
  discord: "https://discord.com/developers/applications",
  twitch: "https://dev.twitch.tv/console/apps",
  "twitch-cli": "https://dev.twitch.tv/docs/cli/",
  "twitch-token-generator": "https://twitchtokengenerator.com/",
  google: "https://console.cloud.google.com/",
  obs: "https://obsproject.com/kb/application-audio-capture-guide",
};

const appId = "com.baconfixation.songrequestplayer";
app.setName("Song Request Player");
app.setAppUserModelId(appId);
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const services = [];
let window;
let closeYouTubeAudio;
let closeDiscordObsMonitor;
let quitting = false;

const alternateProfileFlag = "--song-player-recover-local-profile";
let alternateProfile;
let profileMarker;
let usingAlternateProfile = false;

function configureWindowsCache() {
  if (process.platform !== "win32") return;
  app.commandLine.appendSwitch("disable-http-cache");
  app.commandLine.appendSwitch("disable-gpu-shader-disk-cache");

  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData || !isAbsolute(localAppData)) return;
  const directory = join(localAppData, "Song Request Player", "Chromium");
  if (!existsSync(directory)) return;

  alternateProfile = directory;
  profileMarker = join(app.getPath("userData"), "use-local-credential-profile");
  usingAlternateProfile =
    process.argv.includes(alternateProfileFlag) || existsSync(profileMarker);
  if (usingAlternateProfile) {
    try {
      app.setPath("sessionData", alternateProfile);
    } catch {
      alternateProfile = undefined;
      usingAlternateProfile = false;
    }
  }
}

async function start() {
  const dataDir = app.getPath("userData");
  mkdirSync(dataDir, { recursive: true });
  const audioPickerFile = join(dataDir, "audio-picker.json");
  let lastAudioDirectory;
  let choosingAudio = false;
  try {
    const { directory } = JSON.parse(readFileSync(audioPickerFile, "utf8"));
    if (typeof directory === "string" && isAbsolute(directory))
      lastAudioDirectory = directory;
  } catch (error) {
    if (error.code !== "ENOENT")
      console.warn("Could not restore the last audio folder.");
  }
  const settings = await openSettings(
    join(dataDir, "settings.json"),
    join(app.getAppPath(), ".env"),
    safeStorage,
  );
  if (usingAlternateProfile && !existsSync(profileMarker)) {
    try {
      writeFileSync(profileMarker, "", { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST")
        console.warn("Could not remember the recovered credential profile.");
    }
  }
  const config = settings.runtime();
  const hotkeys = createHotkeys(globalShortcut, (action) => {
    if (!quitting && window && !window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send("queue:hotkey", action);
  });
  services.push(() => hotkeys.clear());
  const youtubeSearchKey = config.YOUTUBE_API_KEY;
  const windows = process.platform === "win32";
  const sourceTools = windows && !app.isPackaged && process.arch === "x64";
  const bundledDirectory = sourceTools
    ? join(dataDir, "youtube-tools", `${ytVersion}-${nodeVersion}`)
    : windows && app.isPackaged
      ? join(process.resourcesPath, "youtube-tools")
      : undefined;
  const prepareTools = sourceTools
    ? (signal) => stageWindowsTools(bundledDirectory, { signal })
    : undefined;
  const audioCache = join(dataDir, "youtube-audio");
  await clearAbandonedYouTubeAudio(audioCache).catch((error) =>
    console.warn("Could not clean the audio cache:", error.code || error.name),
  );
  const youtubeAudio =
    config.YOUTUBE_PLAYBACK === "yt-dlp"
      ? createYouTubeAudio(audioCache, { bundledDirectory, prepareTools })
      : null;
  closeYouTubeAudio = youtubeAudio?.close;
  const settingsView = () => {
    const saved = settings.runtime();
    return {
      ...settings.view(),
      hotkeys: hotkeys.view(),
      hotkeyDefaults,
      discordVoiceConfigured: discordVoiceConfigured(saved),
      restartRequired:
        JSON.stringify(saved) !==
        JSON.stringify({ ...config, YOUTUBE_API_KEY: youtubeSearchKey }),
      spotifyReady:
        !!saved.SPOTIFY_CLIENT_ID &&
        saved.SPOTIFY_CLIENT_ID === config.SPOTIFY_CLIENT_ID,
      spotifyRedirectUri: redirectUri,
    };
  };
  let settingsBusy = false;
  async function settingsAction(task) {
    if (settingsBusy)
      throw new Error("Another settings action is in progress.");
    settingsBusy = true;
    try {
      return await task();
    } finally {
      settingsBusy = false;
    }
  }
  const twitchLimits = (saved) => ({
    owner: saved.TWITCH_BROADCASTER_TRACK_LIMIT,
    moderator: saved.TWITCH_MOD_TRACK_LIMIT,
    vip: saved.TWITCH_VIP_TRACK_LIMIT,
  });
  const appVersion = app.getVersion();
  const windowTitle = `Song Request Player v${appVersion}`;
  const queue = new RequestQueue(join(dataDir, "queue.json"), {
    total: config.QUEUE_LIMIT,
    perViewer: config.PER_VIEWER_LIMIT,
    twitch: twitchLimits(config),
    cooldownMs: config.REQUEST_COOLDOWN_SECONDS * 1000,
  });
  const queueFileFilters = [
    { name: "Song Request Player Queue", extensions: ["json"] },
  ];
  const youtube = createYouTube({
    key: youtubeSearchKey,
    region: config.YOUTUBE_REGION_CODE,
    embed: !youtubeAudio,
    musicOnly: config.YOUTUBE_MUSIC_ONLY === "on",
    listPlaylistWithYtDlp: youtubeAudio?.readPlaylist,
  });
  const spotifySession = spotifySessionStore(
    join(dataDir, "spotify-session.json"),
    safeStorage,
    config.SPOTIFY_CLIENT_ID,
  );
  const spotify = createSpotify({
    sessionStore: spotifySession,
    savedRefreshToken: await spotifySession.load(),
    initiallyEnabled: connectionEnabled(config, "spotify"),
    clientId: config.SPOTIFY_CLIENT_ID,
    openBrowser: (url) => shell.openExternal(url),
  });
  services.push(spotify.close);
  const requests = createRequests(queue, youtube, spotify, config);
  let exportingSpotify = false;
  let spotifyChanging = false;

  const commonPolicy =
    "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; style-src 'self'";
  let ui;
  let outgoingAudio;
  let outgoingAudioTimer;
  services.push(() => clearTimeout(outgoingAudioTimer));
  function nativeAudio(entry) {
    return (
      entry?.track.provider === "local" ||
      (youtubeAudio && entry?.track.provider === "youtube")
    );
  }
  const provider = await serve(
    {
      "player.html": "player.html",
      "audius.html": "player.html",
      "player.bundle.js": "player.bundle.js",
      "player.css": "player.css",
    },
    (name) =>
      name === "audius.html"
        ? `${commonPolicy}; frame-ancestors ${ui.origin}; script-src 'self'; media-src https:`
        : `${commonPolicy}; style-src-elem 'self' 'unsafe-inline'; frame-ancestors ${ui.origin}; script-src 'self' https://www.youtube.com https://w.soundcloud.com; frame-src https://www.youtube.com https://w.soundcloud.com`,
  );
  services.push(provider.close);
  ui = await serve(
    {
      "index.html": "index.html",
      "app.js": "app.js",
      "normalization.js": "normalization.js",
      "stream-audio.js": "stream-audio.js",
      "stream-audio-worklet.js": "stream-audio-worklet.js",
      "app.css": "app.css",
      "settings.js": "settings.js",
      "hotkey-capture.js": "hotkey-capture.js",
      "help.js": "help.js",
      "header-badge.png": "header-badge.png",
    },
    () =>
      `${commonPolicy}; frame-ancestors 'none'; script-src 'self'; media-src 'self'; img-src 'self' ${cspAvatarHosts}; frame-src ${provider.origin}; connect-src ws://127.0.0.1:${overlayPort}`,
    (id) => {
      const entry = queue.state.current;
      for (const candidate of [entry, outgoingAudio]) {
        if (candidate && localAudioId(candidate) === id)
          return fileURLToPath(candidate.track.url);
        const file = youtubeAudio?.fileFor(candidate, id);
        if (file) return file;
      }
    },
  );
  services.push(ui.close);
  const page = ui.base + "index.html";
  const playerUrl = new URL(provider.base + "player.html");
  playerUrl.searchParams.set("parent", ui.origin);
  const overlayPlayback = createOverlayPlayback();
  let autoplayRequestId;
  let overlay;
  let overlayError = "";
  let audioRelay;
  const useVirtualCable = config.HOST_MONITOR_MODE === "obs";
  try {
    if (!useVirtualCable) {
      audioRelay = createObsAudioRelay(await readKey(dataDir), ui.origin);
    }
  } catch (error) {
    console.warn(
      "Could not initialize OBS stream audio:",
      error.code || error.name,
    );
  }
  const avatarFor = createRequesterAvatarLookup(
    () => config.TWITCH_OAUTH_TOKEN,
  );
  try {
    overlay = await serveOverlay(
      () => {
        const playing = overlayPlayback.get();
        return playing
          ? {
              ...playing,
              avatar:
                config.OBS_REQUESTER_AVATAR === "on"
                  ? avatarFor(playing.entry.requester)
                  : null,
            }
          : null;
      },
      () => config,
      overlayPort,
      () => queue.state.pending,
      audioRelay,
    );
    services.push(overlay.close);
  } catch (error) {
    audioRelay?.close();
    overlayError =
      error.code === "EADDRINUSE"
        ? `OBS overlay port ${overlayPort} is in use. Free the port and restart the player.`
        : "The OBS overlay could not start. Restart the player to retry.";
  }
  const statuses = {
    twitch: "Disabled",
    twitchRewards: "Disabled",
    discord: "Disabled",
    youtube: "Disabled",
  };
  const chatIdentities = {};
  const voice = createDiscordVoice({
    initialVolume: queue.state.volume,
    initialTrim: queue.state.discordVolume,
    captureDevice: useVirtualCable
      ? config.DISCORD_VOICE_CAPTURE_DEVICE
      : undefined,
    getChannel: () =>
      chat.voiceChannel(
        config.DISCORD_GUILD_ID,
        config.DISCORD_VOICE_CHANNEL_ID,
      ),
    async resolveAudio(entry) {
      if (entry.track.provider === "local")
        return fileURLToPath(entry.track.url);
      if (entry.track.provider === "youtube" && youtubeAudio) {
        return youtubeAudio.fileFor(entry, await youtubeAudio.prepare(entry));
      }
    },
    publish: () => publish(),
  });
  let obsMonitor;
  function monitorState() {
    const configured = discordVoiceConfigured(config);
    const inChannel =
      configured &&
      statuses.discord === "Connected" &&
      chat.memberInVoiceChannel(
        config.DISCORD_GUILD_ID,
        config.DISCORD_VOICE_CHANNEL_ID,
        config.DISCORD_MONITOR_USER_ID,
      );
    const mode = queue.state.discordMonitor;
    const requested =
      configured && (mode === "discord" || (mode === "auto" && inChannel));
    return {
      requested,
      inChannel,
      userConfigured: Boolean(config.DISCORD_MONITOR_USER_ID),
      active:
        requested &&
        statuses.discord === "Connected" &&
        voice.view().transmitting,
      obs: obsMonitor?.view(),
    };
  }
  const snapshot = () => {
    const clean = (entry) => {
      if (!entry) return null;
      const { provider: type, mediaId, embeddingBlocked } = entry.track;
      return {
        id: entry.id,
        fallback: entry.fallback === true,
        requester: {
          source: entry.requester.source,
          name: entry.requester.name,
          avatar: safeAvatar(entry.requester.source, entry.requester.avatar),
        },
        track: {
          provider: type,
          title: displayTrackTitle(entry.track),
          mediaId,
          embeddingBlocked: embeddingBlocked && !youtubeAudio,
          url: playbackUrl(entry, ui.base),
        },
        original: entry.original,
      };
    };
    const { history, fallbackResume, ...publicState } = queue.state;
    return {
      ...publicState,
      previousAvailable: history.length > 0,
      current: clean(queue.state.current),
      pending: queue.state.pending.map(clean),
      statuses: { ...statuses },
      chatIdentities: { ...chatIdentities },
      discordVoice: {
        ...voice.view(),
        configured: discordVoiceConfigured(config),
        available: statuses.discord === "Connected",
      },
      discordMonitoring: monitorState(),
      playerUrl: playerUrl.href,
      appVersion,
      overlayAvailable: Boolean(overlay),
      overlayError,
      obsAudioPublisher: overlay?.audioPublisher,
      useVirtualCable,
      windowsVolumeMixer: process.platform === "win32",
      autoplayRequestId,
      fallbackPlaylist: fallback.view(),
      normalizationTarget: config.NORMALIZATION_TARGET_DB,
      normalizationMaxBoost: config.NORMALIZATION_MAX_BOOST_DB,
      normalizationMaxCut: config.NORMALIZATION_MAX_CUT_DB,
      normalizationAttack: config.NORMALIZATION_ATTACK_MS,
      normalizationRelease: config.NORMALIZATION_RELEASE_MS,
      normalizationKnee: config.NORMALIZATION_KNEE_DB,
      enabledRequestServices: enabledRequestServices(config),
      overlayMeter: config.OBS_METER === "on",
      overlayVisualization: config.OBS_VISUALIZATION,
      queueRecoveryFile: queue.recoveredFile
        ? basename(queue.recoveredFile)
        : "",
      youtubePlayback: config.YOUTUBE_PLAYBACK,
      spotifyConnected: spotify.connected(),
      spotifySessionSaved: spotify.hasSession(),
      serviceConnections: Object.fromEntries(
        Object.keys(connectionFlags).map((service) => [
          service,
          {
            enabled: connectionEnabled(config, service),
            configured: connectionConfigured(config, service),
          },
        ]),
      ),
      spotifyYouTubeAuto: config.SPOTIFY_YOUTUBE_AUTO === "on",
      audioCrossfade: config.AUDIO_CROSSFADE_SECONDS,
    };
  };
  const publish = () => {
    if (quitting) return;
    if (obsMonitor) obsMonitor.setDesired(monitorState().active);
    if (window && !window.isDestroyed())
      window.webContents.send("queue:state", snapshot());
  };
  const fallback = createFallbackPlaylist({
    spotify,
    youtube,
    publish,
    idle: () => !queue.state.current && !queue.state.pending.length,
    start: (track, original) => queue.startFallback(track, original),
  });
  fallback.configure(
    config.FALLBACK_PLAYLIST_URL,
    config.FALLBACK_PLAYLIST_SHUFFLE === "on",
  );
  services.push(() => fallback.configure(""));
  const chat = createChatConnections(
    queue,
    requests,
    (platform, value, identity) => {
      statuses[platform] = value;
      if (identity) chatIdentities[platform] = identity;
      else delete chatIdentities[platform];
      publish();
    },
    config,
    voice.channelChanged,
    (userId) => {
      if (userId === config.DISCORD_MONITOR_USER_ID) publish();
    },
  );
  if (config.DISCORD_MONITOR_OBS_INPUT) {
    obsMonitor = createDiscordObsMonitor({
      inputName: config.DISCORD_MONITOR_OBS_INPUT,
      port: config.DISCORD_MONITOR_OBS_PORT,
      password: config.DISCORD_MONITOR_OBS_PASSWORD,
      publish,
    });
    closeDiscordObsMonitor = () => obsMonitor.close();
  }
  services.push(chat.close);
  services.push(() => voice.leave());
  let playingEntry;
  let attemptedLookahead;
  function syncYouTubeAudio() {
    if (!youtubeAudio) return;
    const { current, pending } = queue.state;
    if (playingEntry !== current) {
      playingEntry = undefined;
      attemptedLookahead = undefined;
    }
    const next =
      playingEntry && pending[0]?.track.provider === "youtube"
        ? pending[0]
        : undefined;
    youtubeAudio.clearUnless(current, next, outgoingAudio);
    if (next === attemptedLookahead) return;
    attemptedLookahead = next;
    // A failed preload can be retried normally when the track becomes current.
    if (next) youtubeAudio.prepare(next).catch(() => {});
  }
  queue.onChange = (previous, added) => {
    const { current, pending } = queue.state;
    if (
      previous.volume !== queue.state.volume ||
      previous.discordVolume !== queue.state.discordVolume
    ) {
      voice.setVolume(queue.state.volume, queue.state.discordVolume);
    }
    voice.trackChanged(current);
    if (current || pending[0]?.id !== autoplayRequestId)
      autoplayRequestId = undefined;
    if (
      config.AUTO_PLAY_REQUESTS === "on" &&
      !previous.current &&
      !previous.pending.length &&
      added &&
      ["twitch", "discord", "youtube"].includes(added.requester.source)
    ) {
      autoplayRequestId = added.id;
    }
    if (previous.current && previous.current.id !== current?.id) {
      clearTimeout(outgoingAudioTimer);
      outgoingAudio = undefined;
      if (
        config.AUDIO_CROSSFADE_SECONDS &&
        nativeAudio(previous.current) &&
        nativeAudio(current)
      ) {
        outgoingAudio = previous.current;
        outgoingAudioTimer = setTimeout(
          () => {
            outgoingAudio = undefined;
            syncYouTubeAudio();
          },
          (config.AUDIO_CROSSFADE_SECONDS + 9) * 1000,
        );
        outgoingAudioTimer.unref();
      }
    }
    overlayPlayback.queueChanged(
      current,
      previous.current,
      config.OBS_TRANSITION_HOLD,
    );
    chat.queueChanged(previous.current?.fallback ? null : previous.current);
    syncYouTubeAudio();
    publish();
    void fallback.fill();
  };

  const desktopUser = { source: "desktop", id: "host", name: "Host" };
  function applyLiveSettings() {
    const saved = settings.runtime();
    for (const key of Object.keys({
      ...overlayDefaults,
      ...queueOverlayDefaults,
    }))
      config[key] = saved[key];
    for (const key of Object.keys(requestDefaults)) config[key] = saved[key];
    for (const key of Object.keys(queuePermissionDefaults))
      config[key] = saved[key];
    if (config.AUTO_PLAY_REQUESTS === "off") autoplayRequestId = undefined;
    config.AUDIO_CROSSFADE_SECONDS = saved.AUDIO_CROSSFADE_SECONDS;
    const previousPlaylist = config.FALLBACK_PLAYLIST_URL;
    for (const key of Object.keys(playbackDefaults)) config[key] = saved[key];
    hotkeys.apply(config);
    fallback.configure(
      config.FALLBACK_PLAYLIST_URL,
      config.FALLBACK_PLAYLIST_SHUFFLE === "on",
    );
    fallback.retry();
    if (previousPlaylist !== config.FALLBACK_PLAYLIST_URL)
      queue.clearFallbackResume();
    if (
      previousPlaylist !== config.FALLBACK_PLAYLIST_URL &&
      queue.state.current?.fallback
    ) {
      queue.advance(queue.state.current.id);
    }
    void fallback.fill();
    queue.limits.twitch = twitchLimits(saved);
    if (saved.DISCORD_VOICE_CHANNEL_ID !== config.DISCORD_VOICE_CHANNEL_ID)
      voice.leave();
    config.DISCORD_VOICE_CHANNEL_ID = saved.DISCORD_VOICE_CHANNEL_ID;
    config.DISCORD_MONITOR_USER_ID = saved.DISCORD_MONITOR_USER_ID;
    chat.apply(config, saved);
    config.SPOTIFY_CONNECTION_ENABLED = saved.SPOTIFY_CONNECTION_ENABLED;
    spotify.setEnabled(connectionEnabled(config, "spotify"));
    config.TWITCH_BROADCASTER_TRACK_LIMIT =
      saved.TWITCH_BROADCASTER_TRACK_LIMIT;
    publish();
  }
  function currentPlayback(id, url) {
    return matchPlayback(queue.state.current, id, url, ui.base);
  }
  async function setChatConnection(service, enabled) {
    if (
      !["twitch", "discord", "youtube"].includes(service) ||
      typeof enabled !== "boolean"
    )
      throw new Error("Unknown chat service or connection state.");
    if (enabled && !connectionConfigured(config, service))
      throw new Error("Save the service connection settings first.");
    return settingsAction(async () => {
      await settings.save({
        settings: { [connectionFlags[service]]: enabled ? "on" : "off" },
      });
      if (service === "discord" && !enabled) voice.leave();
      chat.apply(config, settings.runtime(), service);
      publish();
    });
  }

  async function saveSpotifyEnabled(enabled) {
    return settingsAction(async () => {
      await settings.save({
        settings: { [connectionFlags.spotify]: enabled ? "on" : "off" },
      });
      config.SPOTIFY_CONNECTION_ENABLED = enabled ? "on" : "off";
      spotify.setEnabled(enabled);
      publish();
    });
  }
  const handlers = {
    state: snapshot,
    requesterAvatar: (id) => {
      const { current, pending } = queue.state;
      const entry =
        current?.id === id ? current : pending.find((item) => item.id === id);
      return entry?.requester.source === "twitch"
        ? avatarFor(entry.requester, true)
        : null;
    },
    start: () => {
      queue.start();
      fallback.retry();
      void fallback.fill();
    },
    advance: (id, expectedNext, expectedUrl, failure) => {
      if (queue.state.current?.id !== id) return false;
      if (expectedUrl !== undefined && !currentPlayback(id, expectedUrl))
        return false;
      if (expectedNext && queue.state.pending[0]?.id !== expectedNext)
        return false;
      if (
        typeof failure === "string" &&
        queue.state.current?.id === id &&
        queue.state.current.fallback
      ) {
        fallback.failed(queue.state.current, failure.slice(0, 250));
      }
      queue.advance(id);
      return true;
    },
    previous: (id, expectedUrl) => {
      if (id !== null && !currentPlayback(id, expectedUrl)) return false;
      return queue.previous(id);
    },
    remove: (id) => queue.remove(id),
    moveUp: (id) => queue.moveUp(id),
    setRequestsOpen: (open) => queue.setRequestsOpen(open),
    volume: (value) => {
      queue.volume(value);
      voice.setVolume(queue.state.volume, undefined);
    },
    discordMonitor: (value) => {
      if (discordVoiceConfigured(config)) queue.discordMonitor(value);
    },
    discordVolume: (value) => {
      if (!discordVoiceConfigured(config)) return;
      queue.discordVolume(value);
      voice.setVolume(undefined, queue.state.discordVolume);
    },
    previewDiscordGain: (value, trim) =>
      voice.setVolume(value, discordVoiceConfigured(config) ? trim : undefined),
    normalizeVolume: (enabled) => queue.normalizeVolume(enabled),
    add: (input, service) => requests.add(input, desktopUser, service),
    saveQueue: async () => {
      const state = {
        ...queue.state,
        current: queue.state.current?.fallback ? null : queue.state.current,
      };
      if (!state.current && !state.pending.length)
        throw new Error("Add a song before saving the queue.");
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: "Save Song Queue",
        defaultPath: "song-request-queue.json",
        filters: queueFileFilters,
      });
      if (canceled || !filePath) return;
      const directory = realpathSync(dataDir);
      return saveQueueFile(
        filePath,
        state,
        protectedDataFiles(directory),
      );
    },
    loadQueue: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: "Load Song Queue",
        properties: ["openFile"],
        filters: queueFileFilters,
      });
      if (canceled || !filePaths[0]) return;
      const entries = await readQueueFile(filePaths[0]);
      await youtube.checkImportedTracks(entries);
      return queue.appendSavedEntries(entries);
    },
    replace: (id, input) => requests.replace(id, input),
    alternatives: (id, input, auto) => requests.alternatives(id, input, auto),
    resolveApplePlayback: requests.resolveApplePlayback,
    setServiceConnection: setChatConnection,
    connectSpotify: async () => {
      if (spotifyChanging)
        throw new Error("Another Spotify connection action is in progress.");
      spotifyChanging = true;
      try {
        await spotify.resume();
        await saveSpotifyEnabled(true);
        fallback.retry();
        void fallback.fill();
      } catch (error) {
        spotify.setEnabled(connectionEnabled(config, "spotify"));
        throw error;
      } finally {
        spotifyChanging = false;
        publish();
      }
    },
    disconnectSpotify: async () => {
      if (exportingSpotify || spotifyChanging)
        throw new Error("Wait for the current Spotify action to finish.");
      await saveSpotifyEnabled(false);
    },
    forgetSpotify: async () => {
      if (exportingSpotify || spotifyChanging)
        throw new Error("Wait for the current Spotify action to finish.");
      spotifyChanging = true;
      try {
        const result = await dialog.showMessageBox(window, {
          type: "warning",
          title: "Forget Spotify sign-in?",
          message: "Remove the saved Spotify authorization?",
          detail:
            "You will need to sign in again to use Spotify. Your Client ID and other settings will be kept.",
          buttons: ["Cancel", "Forget sign-in"],
          defaultId: 0,
          cancelId: 0,
        });
        if (result.response !== 1) return;
        await saveSpotifyEnabled(false);
        await spotify.disconnect();
      } finally {
        spotifyChanging = false;
        publish();
      }
    },
    exportSpotify: async () => {
      if (exportingSpotify)
        throw new Error("A Spotify playlist export is already in progress.");
      const entries = [queue.state.current, ...queue.state.pending].filter(
        (entry) => entry && !entry.fallback,
      );
      exportingSpotify = true;
      try {
        const date = new Intl.DateTimeFormat("en-US", {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date());
        return await spotify.exportPlaylist(
          entries,
          `Song Request Player – ${date}`,
        );
      } finally {
        exportingSpotify = false;
      }
    },
    openSpotifyPlaylist: async (id) => {
      const url = playlistUrl(id);
      try {
        await shell.openExternal(`spotify:playlist:${id}`);
      } catch {
        await shell.openExternal(url);
      }
    },
    playbackStarted: (id, url, elapsed) => {
      const current = currentPlayback(id, url);
      if (!current) return;
      overlayPlayback.start(current);
      voice.start(current, elapsed);
      if (!youtubeAudio) return;
      playingEntry = current;
      syncYouTubeAudio();
    },
    playbackStopped: (id, url) => {
      const entry = currentPlayback(id, url);
      if (entry) {
        overlayPlayback.stop(entry);
        voice.stop();
      }
    },
    playbackTelemetry: (id, url, data) => {
      const entry = currentPlayback(id, url);
      if (overlay && entry) overlayPlayback.sample(entry, data);
    },
    copyOverlayUrl: (queueOverlay) => {
      if (!overlay) throw new Error(overlayError);
      clipboard.writeText(
        queueOverlay === true ? overlay.queueUrl : overlay.url,
      );
    },
    copyObsAudioUrl: () => {
      if (!overlay?.audioUrl)
        throw new Error(overlayError || "OBS stream audio is unavailable.");
      clipboard.writeText(overlay.audioUrl);
    },
    openWindowsVolumeMixer: () => {
      if (process.platform !== "win32")
        throw new Error("The Windows Volume Mixer is unavailable.");
      return shell.openExternal("ms-settings:apps-volume");
    },
    youtubeAudio: async (id) => {
      const entry = queue.state.current;
      if (
        !youtubeAudio ||
        entry?.id !== id ||
        entry?.track.provider !== "youtube"
      ) {
        throw new Error("This YouTube playback request is no longer active.");
      }
      const audioId = await youtubeAudio.prepare(entry);
      const current = currentPlayback(id, entry.track.url);
      if (!current || !youtubeAudio.fileFor(current, audioId)) {
        throw new Error("This YouTube playback request is no longer active.");
      }
      try {
        queue.updateCurrentTitle(
          current,
          youtubeAudio.titleFor(current, audioId),
        );
      } catch (error) {
        console.warn(
          "Could not save the YouTube track title:",
          error.code || error.name,
        );
      }
      return ui.base + "audio/" + audioId;
    },
    settings: settingsView,
    beginHotkeyCapture: () => {
      if (quitting || !window?.isFocused())
        throw new Error("Focus the player window and try again.");
      hotkeys.suspend();
    },
    endHotkeyCapture: () => {
      if (!quitting) hotkeys.resume();
      return hotkeys.view();
    },
    joinDiscordVoice: () => {
      if (!config.DISCORD_VOICE_CHANNEL_ID)
        throw new Error("Save a Discord voice channel ID first.");
      if (statuses.discord !== "Connected")
        throw new Error("Connect the Discord bot before joining voice.");
      if (
        useVirtualCable &&
        (!config.DISCORD_VOICE_CAPTURE_DEVICE || process.platform !== "win32")
      ) {
        throw new Error(
          "All-modes Discord audio needs the Windows recording device in Playback settings.",
        );
      }
      return voice.join();
    },
    leaveDiscordVoice: () => voice.leave(),
    reconnectChat: (platform) => {
      if (!Object.hasOwn(statuses, platform))
        throw new Error("Unknown chat service.");
      if (platform === "twitchRewards" && !connectionEnabled(config, "twitch"))
        throw new Error(
          "Connect Twitch before retrying channel point requests.",
        );
      if (!connectionEnabled(config, platform))
        return setChatConnection(platform, true);
      if (platform === "discord") voice.leave();
      chat.apply(config, settings.runtime(), platform);
    },
    openHelpLink: (key) => {
      if (typeof key === "string" && Object.hasOwn(helpLinks, key))
        return shell.openExternal(helpLinks[key]);
      throw new Error("This help link is unavailable.");
    },
    copySpotifyRedirect: () => clipboard.writeText(redirectUri),
    listTwitchRewards: () => listTwitchRewards(settings.runtime()),
    saveSettings: (patch) =>
      settingsAction(async () => {
        await settings.save(patch);
        applyLiveSettings();
        return settingsView();
      }),
    importSettings: () =>
      settingsAction(async () => {
        const { canceled, filePaths } = await dialog.showOpenDialog(window, {
          title: "Import Song Request Player Settings",
          properties: ["openFile", "showHiddenFiles"],
          filters: [
            { name: "Settings", extensions: ["json", "env"] },
            { name: "All Files", extensions: ["*"] },
          ],
        });
        if (canceled || !filePaths[0]) return;
        const confirmation = await dialog.showMessageBox(window, {
          type: "question",
          title: "Import Settings",
          message:
            "Replace matching saved settings with settings from this file?",
          detail:
            "This also discards unsaved edits in the Settings tab. Imported credentials are saved when the file includes them.",
          buttons: ["Cancel", "Import Settings"],
          defaultId: 0,
          cancelId: 0,
        });
        if (confirmation.response !== 1) return;
        await settings.importFile(filePaths[0]);
        applyLiveSettings();
        return settingsView();
      }),
    exportSettings: (includeCredentials) =>
      settingsAction(async () => {
        const { canceled, filePath } = await dialog.showSaveDialog(window, {
          title: "Export Song Request Player Settings",
          defaultPath: "song-request-player-settings.json",
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (canceled || !filePath) return false;
        await settings.exportFile(filePath, includeCredentials === true);
        return true;
      }),
    restart: () => {
      if (settingsBusy)
        throw new Error("Wait for the current settings action to finish.");
      app.relaunch();
      app.quit();
    },
    openSpotify: (id) => {
      const current = queue.state.current;
      if (current?.id === id && current.track.provider === "spotify")
        return shell.openExternal(parseTrack(current.track.url).url);
    },
    local: async (id) => {
      if (choosingAudio) return;
      choosingAudio = true;
      try {
        const current = queue.state.current;
        let defaultPath;
        try {
          if (lastAudioDirectory && statSync(lastAudioDirectory).isDirectory())
            defaultPath = lastAudioDirectory;
        } catch {
          // A previously selected folder can be moved or unavailable.
        }
        const { canceled, filePaths } = await dialog.showOpenDialog(window, {
          title: id ? "Choose a replacement audio file" : "Add audio files",
          defaultPath,
          properties: id ? ["openFile"] : ["openFile", "multiSelections"],
          filters: [
            {
              name: "Audio",
              extensions: Object.keys(audioTypes).map((ext) => ext.slice(1)),
            },
          ],
        });
        if (canceled || !filePaths.length) return;
        const entries = (id ? filePaths.slice(0, 1) : filePaths).map((file) => {
          const extension = extname(file);
          if (!Object.hasOwn(audioTypes, extension.toLowerCase()))
            throw new Error("Choose supported audio files.");
          return {
            track: {
              provider: "local",
              title: basename(file, extension),
              url: pathToFileURL(file).href,
            },
            requester: desktopUser,
          };
        });
        lastAudioDirectory = dirname(filePaths[0]);
        await writeJson(audioPickerFile, {
          directory: lastAudioDirectory,
        }).catch(() => {
          console.warn("Could not save the last audio folder.");
        });
        if (!id)
          return queue.appendSavedEntries(entries, "The selected audio files");
        if (queue.state.current !== current)
          throw new Error("The active playback source changed.");
        queue.replace(id, entries[0].track);
      } finally {
        choosingAudio = false;
      }
    },
  };

  for (const [action, handle] of Object.entries(handlers)) {
    ipcMain.handle(`queue:${action}`, async (event, ...args) => {
      if (
        event.sender !== window?.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== page
      )
        return { error: "Player action unavailable." };
      try {
        const value = await handle(...args);
        return {
          value: [
            "state",
            "requesterAvatar",
            "alternatives",
            "resolveApplePlayback",
            "advance",
            "previous",
            "youtubeAudio",
            "settings",
            "endHotkeyCapture",
            "saveSettings",
            "importSettings",
            "exportSettings",
            "exportSpotify",
            "local",
            "saveQueue",
            "loadQueue",
            "listTwitchRewards",
          ].includes(action)
            ? value
            : undefined,
        };
      } catch (error) {
        if (error.code) console.error("Player action failed:", error.code);
        return {
          error: error.code
            ? "Could not complete that action. Check the connection or local files."
            : error.message,
        };
      }
    });
  }

  const browserSession = session.fromPartition("song-request-player");
  browserSession.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.webRequest.onBeforeSendHeaders(
    { urls: ["https://www.youtube.com/embed/*"] },
    (details, callback) => {
      const headers = details.requestHeaders;
      const supplied = Object.keys(headers).some(
        (name) => name.toLowerCase() === "referer" && headers[name],
      );
      if (!supplied) headers.Referer = `https://${appId}/`;
      callback({ requestHeaders: headers });
    },
  );
  chat.apply(null, config);
  window = new BrowserWindow({
    title: windowTitle,
    width: 1180,
    height: 850,
    minWidth: 670,
    minHeight: 570,
    backgroundColor: "#101219",
    autoHideMenuBar: true,
    webPreferences: {
      session: browserSession,
      preload: join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  window.on("page-title-updated", (event) => event.preventDefault());
  window.on("blur", () => { if (!quitting) hotkeys.resume(); });
  window.webContents.on("dom-ready", () => { if (!quitting) hotkeys.resume(); });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("render-process-gone", () => {
    if (!quitting) hotkeys.resume();
    overlayPlayback.clear();
    voice.leave();
    voice.stop();
  });
  hotkeys.apply(config);
  await window.loadURL(page);
  void fallback.fill();
  publish();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  configureWindowsCache();
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    const cleanup = [];
    for (const stop of [...services].reverse()) {
      try { cleanup.push(Promise.resolve(stop())); }
      catch (error) { cleanup.push(Promise.reject(error)); }
    }
    for (const stop of [closeYouTubeAudio, closeDiscordObsMonitor]) {
      if (stop) cleanup.push(Promise.resolve().then(() => stop()));
    }
    Promise.allSettled(cleanup).then((results) => {
      if (results.some((result) => result.status === "rejected"))
        console.warn("Some player resources could not be closed cleanly.");
      app.quit();
    });
  });
  app
    .whenReady()
    .then(start)
    .catch((error) => {
      if (
        error instanceof CredentialUnlockError &&
        alternateProfile &&
        !usingAlternateProfile
      ) {
        app.relaunch({
          args: [...process.argv.slice(1), alternateProfileFlag],
        });
        app.quit();
        return;
      }
      dialog.showErrorBox(
        "Song Request Player",
        error.code ? `Startup failed (${error.code}).` : error.message,
      );
      app.quit();
    });
}
