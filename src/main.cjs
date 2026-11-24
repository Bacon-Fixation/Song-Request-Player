const { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, session, shell } = require('electron');
const { existsSync, mkdirSync, realpathSync, writeFileSync } = require('node:fs');
const { basename, extname, isAbsolute, join } = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { parseTrack, displayTrackTitle } = require('./links.cjs');
const { RequestQueue } = require('./queue.cjs');
const { saveQueueFile, readQueueFile } = require('./queue-backup.cjs');
const { listTwitchRewards } = require('./twitch-rewards.cjs');
const { createChatConnections } = require('./chat.cjs');
const { createYouTube } = require('./youtube.cjs');
const { createRequests } = require('./requests.cjs');
const { requestDefaults } = require('./track-policy.cjs');
const { serve, audioTypes } = require('./server.cjs');
const { serveOverlay, overlayPort, overlayDefaults, createOverlayPlayback } = require('./obs-overlay.cjs');
const { createRequesterAvatarLookup, safeAvatar, cspAvatarHosts } = require('./requester-avatar.cjs');
const { queuePermissionDefaults } = require('./chat-queue.cjs');
const { CredentialUnlockError, openSettings } = require('./settings.cjs');
const { createYouTubeAudio, clearAbandonedYouTubeAudio } = require('./youtube-audio.cjs');
const { stageWindowsTools, ytVersion, nodeVersion } = require('./windows-youtube-tools.cjs');
const { createSpotify, playlistUrl, redirectUri } = require('./spotify.cjs');

const helpLinks = {
  spotify: 'https://developer.spotify.com/dashboard',
  'spotify-quota': 'https://developer.spotify.com/documentation/web-api/concepts/quota-modes',
  discord: 'https://discord.com/developers/applications',
  twitch: 'https://dev.twitch.tv/console/apps',
  'twitch-cli': 'https://dev.twitch.tv/docs/cli/',
  google: 'https://console.cloud.google.com/',
  obs: 'https://obsproject.com/kb/application-audio-capture-guide'
};

const appId = 'com.baconfixation.songrequestplayer';
app.setName('Song Request Player');
app.setAppUserModelId(appId);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const services = [];
let window;
let closeYouTubeAudio;
let quitting = false;

const alternateProfileFlag = '--song-player-recover-local-profile';
let alternateProfile;
let profileMarker;
let usingAlternateProfile = false;

function configureWindowsCache() {
  if (process.platform !== 'win32') return;
  app.commandLine.appendSwitch('disable-http-cache');
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData || !isAbsolute(localAppData)) return;
  const directory = join(localAppData, 'Song Request Player', 'Chromium');
  if (!existsSync(directory)) return;

  alternateProfile = directory;
  profileMarker = join(app.getPath('userData'), 'use-local-credential-profile');
  usingAlternateProfile = process.argv.includes(alternateProfileFlag) || existsSync(profileMarker);
  if (usingAlternateProfile) {
    try {
      app.setPath('sessionData', alternateProfile);
    } catch {
      alternateProfile = undefined;
      usingAlternateProfile = false;
    }
  }
}

async function start() {
  const dataDir = app.getPath('userData');
  mkdirSync(dataDir, { recursive: true });
  const settings = await openSettings(join(dataDir, 'settings.json'), join(app.getAppPath(), '.env'), safeStorage);
  if (usingAlternateProfile && !existsSync(profileMarker)) {
    try {
      writeFileSync(profileMarker, '', { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') console.warn('Could not remember the recovered credential profile.');
    }
  }
  const config = settings.runtime();
  const youtubeSearchKey = config.YOUTUBE_API_KEY;
  const windows = process.platform === 'win32';
  const sourceTools = windows && !app.isPackaged && process.arch === 'x64';
  const bundledDirectory = sourceTools
    ? join(dataDir, 'youtube-tools', `${ytVersion}-${nodeVersion}`)
    : windows && app.isPackaged ? join(process.resourcesPath, 'youtube-tools') : undefined;
  const prepareTools = sourceTools ? signal => stageWindowsTools(bundledDirectory, { signal }) : undefined;
  const audioCache = join(dataDir, 'youtube-audio');
  await clearAbandonedYouTubeAudio(audioCache).catch(error => console.warn('Could not clean the audio cache:', error.code || error.name));
  const youtubeAudio = config.YOUTUBE_PLAYBACK === 'yt-dlp'
    ? createYouTubeAudio(audioCache, { bundledDirectory, prepareTools }) : null;
  closeYouTubeAudio = youtubeAudio?.close;
  const settingsView = () => {
    const saved = settings.runtime();
    return {
      ...settings.view(), restartRequired: JSON.stringify(saved) !== JSON.stringify({ ...config, YOUTUBE_API_KEY: youtubeSearchKey }),
      spotifyReady: !!saved.SPOTIFY_CLIENT_ID && saved.SPOTIFY_CLIENT_ID === config.SPOTIFY_CLIENT_ID,
      spotifyRedirectUri: redirectUri
    };
  };
  let settingsBusy = false;
  async function settingsAction(task) {
    if (settingsBusy) throw new Error('Another settings action is in progress.');
    settingsBusy = true;
    try { return await task(); }
    finally { settingsBusy = false; }
  }
  const twitchLimits = saved => ({
    owner: saved.TWITCH_BROADCASTER_TRACK_LIMIT, moderator: saved.TWITCH_MOD_TRACK_LIMIT, vip: saved.TWITCH_VIP_TRACK_LIMIT
  });
  const appVersion = app.getVersion();
  const windowTitle = `Song Request Player v${appVersion}`;
  const queue = new RequestQueue(join(dataDir, 'queue.json'), {
    total: config.QUEUE_LIMIT,
    perViewer: config.PER_VIEWER_LIMIT,
    twitch: twitchLimits(config),
    cooldownMs: config.REQUEST_COOLDOWN_SECONDS * 1000
  });
  const queueFileFilters = [{ name: 'Song Request Player Queue', extensions: ['json'] }];
  const youtube = createYouTube({
    key: youtubeSearchKey,
    region: config.YOUTUBE_REGION_CODE,
    embed: !youtubeAudio, musicOnly: config.YOUTUBE_MUSIC_ONLY === 'on'
  });
  const spotify = createSpotify({
    clientId: config.SPOTIFY_CLIENT_ID, openBrowser: url => shell.openExternal(url)
  });
  services.push(spotify.disconnect);
  const requests = createRequests(queue, youtube, spotify, config);
  let exportingSpotify = false;

  const commonPolicy = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; style-src 'self'";
  let ui;
  let outgoingAudio;
  let outgoingAudioTimer;
  services.push(() => clearTimeout(outgoingAudioTimer));
  function nativeAudio(entry) {
    return entry?.track.provider === 'local' || (youtubeAudio && entry?.track.provider === 'youtube');
  }
  const provider = await serve({ 'player.html': 'player.html', 'player.bundle.js': 'player.bundle.js', 'player.css': 'player.css' }, () =>
    `${commonPolicy}; style-src-elem 'self' 'unsafe-inline'; frame-ancestors ${ui.origin}; script-src 'self' https://www.youtube.com https://w.soundcloud.com; frame-src https://www.youtube.com https://w.soundcloud.com`);
  services.push(provider.close);
  ui = await serve({ 'index.html': 'index.html', 'app.js': 'app.js', 'normalization.js': 'normalization.js',
    'app.css': 'app.css', 'settings.js': 'settings.js', 'help.js': 'help.js' }, () =>
    `${commonPolicy}; frame-ancestors 'none'; script-src 'self'; media-src 'self'; img-src ${cspAvatarHosts}; frame-src ${provider.origin}`, id => {
    const entry = queue.state.current;
    for (const candidate of [entry, outgoingAudio]) {
      if (candidate?.id === id && candidate.track.provider === 'local') return fileURLToPath(candidate.track.url);
      const file = youtubeAudio?.fileFor(candidate, id);
      if (file) return file;
    }
  });
  services.push(ui.close);
  const page = ui.base + 'index.html';
  const playerUrl = new URL(provider.base + 'player.html');
  playerUrl.searchParams.set('parent', ui.origin);
  const overlayPlayback = createOverlayPlayback();
  let autoplayRequestId;
  let overlay;
  let overlayError = '';
  const avatarFor = createRequesterAvatarLookup(() => config.TWITCH_OAUTH_TOKEN);
  try {
    overlay = await serveOverlay(() => {
      const playing = overlayPlayback.get();
      return playing ? { ...playing,
        avatar: config.OBS_REQUESTER_AVATAR === 'on' ? avatarFor(playing.entry.requester) : null } : null;
    }, () => config);
    services.push(overlay.close);
  } catch (error) {
    overlayError = error.code === 'EADDRINUSE'
      ? `OBS overlay port ${overlayPort} is in use. Free the port and restart the player.`
      : 'The OBS overlay could not start. Restart the player to retry.';
  }
  const statuses = { twitch: 'Disabled', twitchRewards: 'Disabled', discord: 'Disabled', youtube: 'Disabled' };
  const snapshot = () => {
    const clean = entry => {
      if (!entry) return null;
      const { provider: type, url, mediaId, embeddingBlocked } = entry.track;
      return {
        id: entry.id,
        requester: { source: entry.requester.source, name: entry.requester.name,
          avatar: safeAvatar(entry.requester.source, entry.requester.avatar) },
        track: {
          provider: type, title: displayTrackTitle(entry.track), mediaId,
          embeddingBlocked: embeddingBlocked && !youtubeAudio,
          url: type === 'local' ? ui.base + 'audio/' + entry.id : url
        },
        original: entry.original
      };
    };
    return {
      ...queue.state, current: clean(queue.state.current), pending: queue.state.pending.map(clean),
      statuses: { ...statuses }, playerUrl: playerUrl.href, appVersion,
      overlayAvailable: Boolean(overlay), overlayError,
      autoplayRequestId,
      overlayMeter: config.OBS_METER === 'on',
      overlayVisualization: config.OBS_VISUALIZATION,
      queueRecoveryFile: queue.recoveredFile ? basename(queue.recoveredFile) : '',
      youtubePlayback: config.YOUTUBE_PLAYBACK, spotifyConnected: spotify.connected(),
      spotifyYouTubeAuto: config.SPOTIFY_YOUTUBE_AUTO === 'on', audioCrossfade: config.AUDIO_CROSSFADE_SECONDS
    };
  };
  const publish = () => {
    if (window && !window.isDestroyed()) window.webContents.send('queue:state', snapshot());
  };
  const chat = createChatConnections(queue, requests, (platform, value) => {
    statuses[platform] = value;
    publish();
  }, config);
  services.push(chat.close);
  let playingEntry;
  let attemptedLookahead;
  function syncYouTubeAudio() {
    if (!youtubeAudio) return;
    const { current, pending } = queue.state;
    if (playingEntry !== current) {
      playingEntry = undefined;
      attemptedLookahead = undefined;
    }
    const next = playingEntry && pending[0]?.track.provider === 'youtube' ? pending[0] : undefined;
    youtubeAudio.clearUnless(current, next, outgoingAudio);
    if (next === attemptedLookahead) return;
    attemptedLookahead = next;
    // A failed preload can be retried normally when the track becomes current.
    if (next) youtubeAudio.prepare(next).catch(() => {});
  }
  queue.onChange = (previous, added) => {
    const { current, pending } = queue.state;
    if (current || pending[0]?.id !== autoplayRequestId) autoplayRequestId = undefined;
    if (config.AUTO_PLAY_REQUESTS === 'on' && !previous.current && !previous.pending.length
        && added && ['twitch', 'discord', 'youtube'].includes(added.requester.source)) {
      autoplayRequestId = added.id;
    }
    if (previous.current && previous.current.id !== current?.id) {
      clearTimeout(outgoingAudioTimer);
      outgoingAudio = undefined;
      if (config.AUDIO_CROSSFADE_SECONDS && nativeAudio(previous.current) && nativeAudio(current)) {
        outgoingAudio = previous.current;
        outgoingAudioTimer = setTimeout(() => {
          outgoingAudio = undefined;
          syncYouTubeAudio();
        }, (config.AUDIO_CROSSFADE_SECONDS + 9) * 1000);
        outgoingAudioTimer.unref();
      }
    }
    overlayPlayback.queueChanged(current, previous.current, config.OBS_TRANSITION_HOLD);
    chat.queueChanged(previous.current);
    syncYouTubeAudio();
    publish();
  };

  const desktopUser = { source: 'desktop', id: 'host', name: 'Host' };
  function applyLiveSettings() {
    const saved = settings.runtime();
    for (const key of Object.keys(overlayDefaults)) config[key] = saved[key];
    for (const key of Object.keys(requestDefaults)) config[key] = saved[key];
    for (const key of Object.keys(queuePermissionDefaults)) config[key] = saved[key];
    if (config.AUTO_PLAY_REQUESTS === 'off') autoplayRequestId = undefined;
    config.AUDIO_CROSSFADE_SECONDS = saved.AUDIO_CROSSFADE_SECONDS;
    queue.limits.twitch = twitchLimits(saved);
    chat.apply(config, saved);
    config.TWITCH_BROADCASTER_TRACK_LIMIT = saved.TWITCH_BROADCASTER_TRACK_LIMIT;
    publish();
  }
  function currentPlayback(id, url) {
    const current = queue.state.current;
    if (!current || current.id !== id) return;
    const currentUrl = current.track.provider === 'local' ? ui.base + 'audio/' + current.id : current.track.url;
    if (url === currentUrl) return current;
  }
  const handlers = {
    state: snapshot,
    requesterAvatar: id => {
      const { current, pending } = queue.state;
      const entry = current?.id === id ? current : pending.find(item => item.id === id);
      return entry?.requester.source === 'twitch' ? avatarFor(entry.requester, true) : null;
    },
    start: () => queue.start(),
    advance: (id, expectedNext) => {
      if (expectedNext && queue.state.pending[0]?.id !== expectedNext) return;
      queue.advance(id);
    },
    remove: id => queue.remove(id),
    moveUp: id => queue.moveUp(id),
    setRequestsOpen: open => queue.setRequestsOpen(open),
    volume: value => queue.volume(value),
    normalizeVolume: enabled => queue.normalizeVolume(enabled),
    add: (input, service) => requests.add(input, desktopUser, service),
    saveQueue: async () => {
      const state = queue.state;
      if (!state.current && !state.pending.length) throw new Error('Add a song before saving the queue.');
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: 'Save Song Queue', defaultPath: 'song-request-queue.json', filters: queueFileFilters
      });
      if (canceled || !filePath) return;
      const directory = realpathSync(dataDir);
      return saveQueueFile(filePath, state, ['queue.json', 'queue.json.tmp', 'settings.json'].map(name => join(directory, name)));
    },
    loadQueue: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Load Song Queue', properties: ['openFile'], filters: queueFileFilters
      });
      if (canceled || !filePaths[0]) return;
      const entries = await readQueueFile(filePaths[0]);
      await youtube.checkImportedTracks(entries);
      return queue.appendSavedEntries(entries);
    },
    replace: (id, input) => requests.replace(id, input),
    alternatives: (id, input, auto) => requests.alternatives(id, input, auto),
    connectSpotify: async () => {
      await spotify.connect();
      publish();
    },
    disconnectSpotify: () => {
      if (exportingSpotify) throw new Error('Wait for the playlist export to finish.');
      spotify.disconnect();
      publish();
    },
    exportSpotify: async () => {
      if (exportingSpotify) throw new Error('A Spotify playlist export is already in progress.');
      const entries = [queue.state.current, ...queue.state.pending].filter(Boolean);
      exportingSpotify = true;
      try {
        const date = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
        return await spotify.exportPlaylist(entries, `Song Request Player – ${date}`);
      } finally {
        exportingSpotify = false;
      }
    },
    openSpotifyPlaylist: async id => {
      const url = playlistUrl(id);
      try { await shell.openExternal(`spotify:playlist:${id}`); }
      catch { await shell.openExternal(url); }
    },
    playbackStarted: (id, url) => {
      const current = currentPlayback(id, url);
      if (!current) return;
      overlayPlayback.start(current);
      if (!youtubeAudio) return;
      playingEntry = current;
      syncYouTubeAudio();
    },
    playbackStopped: (id, url) => {
      const entry = currentPlayback(id, url);
      if (entry) overlayPlayback.stop(entry);
    },
    playbackTelemetry: (id, url, data) => {
      const entry = currentPlayback(id, url);
      if (overlay && entry) overlayPlayback.sample(entry, data);
    },
    copyOverlayUrl: () => {
      if (!overlay) throw new Error(overlayError);
      clipboard.writeText(overlay.url);
    },
    youtubeAudio: async id => {
      const entry = queue.state.current;
      if (!youtubeAudio || entry?.id !== id || entry?.track.provider !== 'youtube') {
        throw new Error('This YouTube playback request is no longer active.');
      }
      const audioId = await youtubeAudio.prepare(entry);
      const current = currentPlayback(id, entry.track.url);
      if (!current || !youtubeAudio.fileFor(current, audioId)) {
        throw new Error('This YouTube playback request is no longer active.');
      }
      try {
        queue.updateCurrentTitle(current, youtubeAudio.titleFor(current, audioId));
      } catch (error) {
        console.warn('Could not save the YouTube track title:', error.code || error.name);
      }
      return ui.base + 'audio/' + audioId;
    },
    settings: settingsView,
    reconnectChat: platform => {
      if (!Object.hasOwn(statuses, platform)) throw new Error('Unknown chat service.');
      chat.apply(config, settings.runtime(), platform);
    },
    openHelpLink: key => {
      if (typeof key === 'string' && Object.hasOwn(helpLinks, key)) return shell.openExternal(helpLinks[key]);
      throw new Error('This help link is unavailable.');
    },
    copySpotifyRedirect: () => clipboard.writeText(redirectUri),
    listTwitchRewards: () => listTwitchRewards(settings.runtime()),
    saveSettings: patch => settingsAction(async () => {
      await settings.save(patch);
      applyLiveSettings();
      return settingsView();
    }),
    importSettings: () => settingsAction(async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Import Song Request Player Settings',
        properties: ['openFile', 'showHiddenFiles'],
        filters: [{ name: 'Settings', extensions: ['json', 'env'] }, { name: 'All Files', extensions: ['*'] }]
      });
      if (canceled || !filePaths[0]) return;
      const confirmation = await dialog.showMessageBox(window, {
        type: 'question', title: 'Import Settings', message: 'Replace matching saved settings with settings from this file?',
        detail: 'This also discards unsaved edits in the Settings tab. Imported credentials are saved when the file includes them.',
        buttons: ['Cancel', 'Import Settings'], defaultId: 0, cancelId: 0
      });
      if (confirmation.response !== 1) return;
      await settings.importFile(filePaths[0]);
      applyLiveSettings();
      return settingsView();
    }),
    exportSettings: includeCredentials => settingsAction(async () => {
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: 'Export Song Request Player Settings',
        defaultPath: 'song-request-player-settings.json', filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (canceled || !filePath) return false;
      await settings.exportFile(filePath, includeCredentials === true);
      return true;
    }),
    restart: () => {
      if (settingsBusy) throw new Error('Wait for the current settings action to finish.');
      app.relaunch();
      app.quit();
    },
    openSpotify: id => {
      const current = queue.state.current;
      if (current?.id === id && current.track.provider === 'spotify') return shell.openExternal(parseTrack(current.track.url).url);
    },
    local: async id => {
      const current = queue.state.current;
      const selection = await dialog.showOpenDialog(window, {
        title: id ? 'Choose a replacement audio file' : 'Add an audio file',
        properties: ['openFile'],
        filters: [{ name: 'Audio', extensions: Object.keys(audioTypes).map(ext => ext.slice(1)) }]
      });
      const file = selection.filePaths[0];
      if (!file) return;
      if (!Object.hasOwn(audioTypes, extname(file).toLowerCase())) throw new Error('Choose a supported audio file.');
      const track = { provider: 'local', title: basename(file, extname(file)), url: pathToFileURL(file).href };
      if (id) {
        if (queue.state.current !== current) throw new Error('The active playback source changed.');
        queue.replace(id, track);
      }
      else queue.addTrack(track, desktopUser);
    }
  };

  for (const [action, handle] of Object.entries(handlers)) {
    ipcMain.handle(`queue:${action}`, async (event, ...args) => {
      if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame
          || event.senderFrame.url !== page) return { error: 'Player action unavailable.' };
      try {
        const value = await handle(...args);
        return { value: ['state', 'requesterAvatar', 'alternatives', 'youtubeAudio', 'settings', 'saveSettings', 'importSettings',
          'exportSettings', 'exportSpotify', 'saveQueue', 'loadQueue', 'listTwitchRewards'].includes(action) ? value : undefined };
      } catch (error) {
        if (error.code) console.error('Player action failed:', error.code);
        return { error: error.code ? 'Could not complete that action. Check the connection or local files.' : error.message };
      }
    });
  }

  const browserSession = session.fromPartition('song-request-player');
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.webRequest.onBeforeSendHeaders({ urls: ['https://www.youtube.com/embed/*'] }, (details, callback) => {
    const headers = details.requestHeaders;
    const supplied = Object.keys(headers).some(name => name.toLowerCase() === 'referer' && headers[name]);
    if (!supplied) headers.Referer = `https://${appId}/`;
    callback({ requestHeaders: headers });
  });
  chat.apply(null, config);
  window = new BrowserWindow({
    title: windowTitle, width: 1180, height: 850, minWidth: 670, minHeight: 570,
    backgroundColor: '#101219', autoHideMenuBar: true,
    webPreferences: {
      session: browserSession, preload: join(__dirname, 'preload.cjs'), nodeIntegration: false,
      sandbox: true, contextIsolation: true, backgroundThrottling: false
    }
  });
  window.on('page-title-updated', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('render-process-gone', () => {
    overlayPlayback.clear();
  });
  await window.loadURL(page);
  publish();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  configureWindowsCache();
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (quitting) return;
    quitting = true;
    for (const stop of services.reverse()) stop();
    if (closeYouTubeAudio) {
      event.preventDefault();
      closeYouTubeAudio().finally(() => app.quit());
    }
  });
  app.whenReady().then(start).catch(error => {
    if (error instanceof CredentialUnlockError && alternateProfile && !usingAlternateProfile) {
      app.relaunch({ args: [...process.argv.slice(1), alternateProfileFlag] });
      app.quit();
      return;
    }
    dialog.showErrorBox('Song Request Player', error.code ? `Startup failed (${error.code}).` : error.message);
    app.quit();
  });
}
