const fs = require("node:fs/promises");
const { basename, dirname, extname, join, resolve } = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const { parseTrack, audiusId } = require("./links.cjs");
const { audioTypes } = require("./server.cjs");
const { safeAvatar } = require("./requester-avatar.cjs");

const format = "song-request-player-queue";
const maxBytes = 8 * 1024 * 1024;
const invalid = () =>
  new Error("Choose a valid Song Request Player queue file.");

function text(value, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength)
    throw invalid();
  return value;
}

function cleanTrack(track) {
  const title = text(track?.title, 2048);
  let parsed;
  try {
    if (track.provider === "local") {
      const url = new URL(text(track.url, 32768));
      if (url.protocol !== "file:" || url.hostname || url.search || url.hash)
        throw invalid();
      const path = fileURLToPath(url);
      if (!Object.hasOwn(audioTypes, extname(path).toLowerCase()))
        throw invalid();
      parsed = { provider: "local", url: pathToFileURL(path).href };
    } else {
      parsed = parseTrack(track.url);
      if (parsed.provider !== track.provider) throw invalid();
    }
  } catch {
    throw invalid();
  }
  const result = { ...parsed, title };
  if (parsed.provider === "youtube" && track.embeddingBlocked === true)
    result.embeddingBlocked = true;
  if (parsed.provider === "audius") {
    if (typeof track.mediaId !== "string" || !audiusId.test(track.mediaId))
      throw invalid();
    result.mediaId = track.mediaId;
  }
  if (["spotify", "audius", "apple-music"].includes(parsed.provider)) {
    if (typeof track.songTitle === "string" && track.songTitle.length <= 2048)
      result.songTitle = track.songTitle;
    if (
      Array.isArray(track.artists) &&
      track.artists.length <= 50 &&
      track.artists.every(
        (artist) => typeof artist === "string" && artist.length <= 512,
      )
    )
      result.artists = track.artists;
    if (typeof track.album === "string" && track.album.length <= 2048)
      result.album = track.album;
    if (typeof track.explicit === "boolean") result.explicit = track.explicit;
  }
  if (typeof track.channel === "string" && track.channel.length <= 2048)
    result.channel = track.channel;
  return result;
}

function cleanEntry(entry) {
  const requester = entry?.requester;
  if (!["twitch", "discord", "youtube", "desktop"].includes(requester?.source))
    throw invalid();
  const clean = {
    track: cleanTrack(entry.track),
    requester: {
      source: requester.source,
      id: text(requester.id, 128),
      name: text(requester.name, 256),
    },
  };
  if (entry.original != null) clean.original = cleanTrack(entry.original);
  const avatar = safeAvatar(requester.source, requester.avatar);
  if (avatar) clean.requester.avatar = avatar;
  return clean;
}

function hasNetworkAudio(entry) {
  return [entry.track, entry.original].some(
    (track) => track?.provider === "local" && URL.parse(track.url)?.hostname,
  );
}

async function saveQueueFile(destination, state, protectedFiles) {
  const queue = [state.current, ...state.pending].filter(Boolean);
  if (!queue.length) throw new Error("Add a song before saving the queue.");
  const entries = queue
    .filter((entry) => !hasNetworkAudio(entry))
    .map(cleanEntry);
  const skippedNetwork = queue.length - entries.length;
  if (!entries.length)
    throw new Error(
      "This queue only contains network-share audio. Add another track to save a backup.",
    );
  if (entries.length > 500) throw new Error("This queue is too large to save.");
  const destinationPath = resolve(destination);
  const directory = await fs.realpath(dirname(destinationPath));
  const target = join(directory, basename(destinationPath));
  const pathKey = (value) =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const protectedPaths = await Promise.all(
    protectedFiles.map(async (file) => {
      const absolute = resolve(file);
      const parent = dirname(absolute);
      // Resolve the parent so paths are comparable even when the protected file does not exist yet.
      const canonicalParent = await fs.realpath(parent).catch((error) => {
        if (error.code === "ENOENT") return parent;
        throw error;
      });
      return pathKey(join(canonicalParent, basename(absolute)));
    }),
  );
  if (
    basename(target).toLowerCase() === ".env" ||
    protectedPaths.includes(pathKey(target))
  ) {
    throw new Error("Choose a separate file for the saved queue.");
  }
  const data = JSON.stringify({ format, version: 1, entries }, null, 2) + "\n";
  if (Buffer.byteLength(data) > maxBytes)
    throw new Error("This queue is too large to save.");
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, data, { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
  return { saved: entries.length, skippedNetwork };
}

async function readQueueFile(source) {
  const stat = await fs.stat(source);
  if (!stat.isFile() || stat.size > maxBytes) throw invalid();
  const content = await fs.readFile(source, "utf8");
  if (Buffer.byteLength(content) > maxBytes) throw invalid();
  let backup;
  try {
    backup = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    throw invalid();
  }
  if (
    backup?.format !== format ||
    backup.version !== 1 ||
    !Array.isArray(backup.entries) ||
    !backup.entries.length ||
    backup.entries.length > 500
  )
    throw invalid();
  return backup.entries.map(cleanEntry);
}

module.exports = { saveQueueFile, readQueueFile };
