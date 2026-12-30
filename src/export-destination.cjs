const fs = require("node:fs/promises");
const { basename, dirname, join, resolve } = require("node:path");

function protectedDataFiles(directory) {
  return [
    "queue.json", "queue.json.tmp", "settings.json", "spotify-session.json",
    "obs-audio-key", "audio-picker.json", "use-local-credential-profile",
  ].map((name) => join(directory, name));
}

async function canonicalTarget(file) {
  const absolute = resolve(file);
  const parent = dirname(absolute);
  const directory = await fs.realpath(parent).catch((error) => {
    if (error.code === "ENOENT") return parent;
    throw error;
  });
  return join(directory, basename(absolute));
}

async function exportDestination(destination, protectedFiles, message) {
  const key = (path) => process.platform === "win32" ? path.toLowerCase() : path;
  const target = await canonicalTarget(destination);
  const protectedPaths = await Promise.all(protectedFiles.map(canonicalTarget));
  if (basename(target).toLowerCase() === ".env" ||
      protectedPaths.some((path) => key(path) === key(target))) {
    throw new Error(message);
  }
  return target;
}

module.exports = { protectedDataFiles, exportDestination };
