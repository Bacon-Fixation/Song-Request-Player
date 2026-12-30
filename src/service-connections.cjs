const connectionFlags = Object.freeze({
  twitch: "TWITCH_CONNECTION_ENABLED",
  discord: "DISCORD_CONNECTION_ENABLED",
  youtube: "YOUTUBE_CHAT_CONNECTION_ENABLED",
  spotify: "SPOTIFY_CONNECTION_ENABLED",
});
const connectionDefaults = Object.fromEntries(
  Object.values(connectionFlags).map((key) => [key, "on"]),
);
function connectionEnabled(config, service) {
  const name = service === "twitchRewards" ? "twitch" : service;
  const flag = Object.hasOwn(connectionFlags, name) ? connectionFlags[name] : undefined;
  return Boolean(flag && config[flag] !== "off");
}
function connectionConfigured(config, service) {
  switch (service) {
    case "twitch":
      return Boolean(
        config.TWITCH_CHANNEL?.trim() && config.TWITCH_OAUTH_TOKEN?.trim(),
      );
    case "discord":
      return Boolean(
        config.DISCORD_BOT_TOKEN?.trim() &&
        /^\d{17,20}$/.test(config.DISCORD_GUILD_ID ?? ""),
      );
    case "youtube":
      return Boolean(
        config.YOUTUBE_API_KEY?.trim() && config.YOUTUBE_LIVE_VIDEO?.trim(),
      );
    case "spotify":
      return Boolean(config.SPOTIFY_CLIENT_ID?.trim());
    default:
      return false;
  }
}
module.exports = {
  connectionFlags,
  connectionDefaults,
  connectionEnabled,
  connectionConfigured,
};
