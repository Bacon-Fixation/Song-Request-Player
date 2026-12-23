const { contextBridge, ipcRenderer } = require("electron");

const actions = [
  "requesterAvatar",
  "state",
  "start",
  "advance",
  "remove",
  "moveUp",
  "volume",
  "discordVolume",
  "discordMonitor",
  "previewDiscordGain",
  "normalizeVolume",
  "add",
  "replace",
  "alternatives",
  "resolveApplePlayback",
  "openSpotify",
  "local",
  "youtubeAudio",
  "setRequestsOpen",
  "playbackStarted",
  "settings",
  "listTwitchRewards",
  "saveSettings",
  "importSettings",
  "exportSettings",
  "restart",
  "playbackStopped",
  "playbackTelemetry",
  "copyOverlayUrl",
  "copyObsAudioUrl",
  "openWindowsVolumeMixer",
  "saveQueue",
  "loadQueue",
  "setServiceConnection",
  "connectSpotify",
  "forgetSpotify",
  "disconnectSpotify",
  "exportSpotify",
  "openSpotifyPlaylist",
  "openHelpLink",
  "copySpotifyRedirect",
  "reconnectChat",
  "joinDiscordVoice",
  "leaveDiscordVoice",
];
const api = Object.fromEntries(
  actions.map((action) => [
    action,
    async (...args) => {
      const result = await ipcRenderer.invoke(`queue:${action}`, ...args);
      if (result.error) throw new Error(result.error);
      return result.value;
    },
  ]),
);
api.onState = (callback) => {
  ipcRenderer.on("queue:state", (_event, state) => callback(state));
};
contextBridge.exposeInMainWorld("songs", api);
