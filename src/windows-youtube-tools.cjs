const { discardBody } = require("./http-response.cjs");
const { createHash, randomUUID } = require("node:crypto");
const { createReadStream, createWriteStream } = require("node:fs");
const { mkdir, rename, rm } = require("node:fs/promises");
const { dirname, join } = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const ytVersion = "2026.10.26";
const nodeVersion = "24.22.3";
const ytSource = `https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytVersion}`;
const nodeSource = `https://raw.githubusercontent.com/nodejs/node/v${nodeVersion}`;
const assets = [
  {
    file: "yt-dlp.exe",
    url: `https://github.com/yt-dlp/yt-dlp/releases/download/${ytVersion}/yt-dlp.exe`,
    sha256: "f5389d3698ecde4ef06f4e6b1ce0294fe9ac1396228c8990b8d3416d6d177a7d",
  },
  {
    file: "node.exe",
    url: `https://nodejs.org/dist/v${nodeVersion}/win-x64/node.exe`,
    sha256: "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6",
  },
  { file: "licenses/yt-dlp.txt", url: `${ytSource}/LICENSE` },
  {
    file: "licenses/yt-dlp-third-party.txt",
    url: `${ytSource}/THIRD_PARTY_LICENSES.txt`,
  },
  { file: "licenses/node.txt", url: `${nodeSource}/LICENSE` },
];

async function checksum(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

async function stage(target, { file, url, sha256 }, signal) {
  signal?.throwIfAborted();
  const destination = join(target, file);
  if (
    sha256 &&
    (await checksum(destination).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    })) === sha256
  )
    return;
  await mkdir(dirname(destination), { recursive: true });
  const temporary = destination + "." + randomUUID() + ".tmp";
  try {
    const timeout = AbortSignal.timeout(180_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, { signal: requestSignal });
    if (!response.ok || !response.body) {
      await discardBody(response);
      throw new Error(`HTTP ${response.status} for ${file}`);
    }
    const limit = (sha256 ? 120 : 2) * 1024 * 1024;
    let size = 0;
    const bounded = new Transform({
      transform(chunk, _encoding, next) {
        size += chunk.length;
        if (size > limit) next(new Error(`Download is too large for ${file}`));
        else next(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body),
      bounded,
      createWriteStream(temporary, { flags: "wx" }),
      { signal: requestSignal },
    );
    if (!size || (sha256 && (await checksum(temporary)) !== sha256))
      throw new Error(`Download verification failed for ${file}`);
    requestSignal.throwIfAborted();
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function stageWindowsTools(
  target,
  { includeLicenses = false, signal } = {},
) {
  const selected = includeLicenses
    ? assets
    : assets.filter((asset) => asset.sha256);
  const results = await Promise.allSettled(
    selected.map((asset) => stage(target, asset, signal)),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

module.exports = { stageWindowsTools, ytVersion, nodeVersion };
