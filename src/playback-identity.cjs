const { createHash } = require("node:crypto");

// A request keeps its queue ID when its source is replaced. Use a different
// private URL for each local source so delayed media events and range requests
// cannot be mistaken for playback of the replacement.
function localAudioId(entry) {
  if (entry?.track.provider !== "local") return undefined;
  return entry.id + "-" + createHash("sha256").update(entry.track.url).digest("hex");
}

function playbackUrl(entry, base) {
  return entry.track.provider === "local"
    ? base + "audio/" + localAudioId(entry)
    : entry.track.url;
}

function currentPlayback(entry, id, url, base) {
  return entry && entry.id === id && playbackUrl(entry, base) === url ? entry : undefined;
}

module.exports = { localAudioId, playbackUrl, currentPlayback };
