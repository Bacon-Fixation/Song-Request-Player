const http = require("node:http");
const { createReadStream, promises: fs } = require("node:fs");
const { extname, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream/promises");

const audioTypes = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".webm": "audio/webm",
};
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".png": "image/png",
};

async function sendAudio(request, response, file) {
  const stat = await fs.stat(file);
  const type = audioTypes[extname(file).toLowerCase()];
  if (!stat.isFile() || !stat.size || !type)
    return response.writeHead(404).end();
  let start = 0;
  let end = stat.size - 1;
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2]))
      return response
        .writeHead(416, { "Content-Range": `bytes */${stat.size}` })
        .end();
    if (match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else {
      start = Math.max(0, stat.size - Number(match[2]));
    }
    if (start > end)
      return response
        .writeHead(416, { "Content-Range": `bytes */${stat.size}` })
        .end();
    response.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  }
  response.writeHead(range ? 206 : 200, {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1,
  });
  if (request.method === "HEAD") return response.end();
  if (!response.destroyed)
    await pipeline(createReadStream(file, { start, end }), response);
}

function createHandler(
  prefix,
  getHost,
  assets,
  policy,
  getAudio,
  getNowPlaying,
  getSongQueue,
) {
  return async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    try {
      if (
        request.headers.host !== getHost() ||
        !["GET", "HEAD"].includes(request.method) ||
        !request.url.startsWith(prefix)
      ) {
        return response.writeHead(404).end();
      }
      const name = request.url.slice(prefix.length).split("?")[0];
      response.setHeader("Content-Security-Policy", policy(name));
      const getJson =
        name === "now-playing.json"
          ? getNowPlaying
          : name === "song-queue.json"
            ? getSongQueue
            : null;
      if (getJson) {
        const data =
          request.method === "HEAD" ? undefined : JSON.stringify(getJson());
        return response
          .writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
          .end(data);
      }
      if (Object.hasOwn(assets, name)) {
        const data = await fs.readFile(join(__dirname, "ui", assets[name]));
        return response
          .writeHead(200, { "Content-Type": mimeTypes[extname(name)] })
          .end(request.method === "HEAD" ? undefined : data);
      }
      const file = name.startsWith("audio/") && getAudio(name.slice(6));
      if (file) return await sendAudio(request, response, file);
      response.writeHead(404).end();
    } catch {
      if (response.destroyed) return;
      if (!response.headersSent) response.writeHead(404);
      response.end();
    }
  };
}

async function serve(
  assets,
  policy,
  getAudio = () => null,
  {
    port = 0,
    prefix = `/${randomUUID()}/`,
    getNowPlaying,
    getSongQueue,
    upgrade,
  } = {},
) {
  const getHost = () => `127.0.0.1:${server.address().port}`;
  const server = http.createServer(
    createHandler(
      prefix,
      getHost,
      assets,
      policy,
      getAudio,
      getNowPlaying,
      getSongQueue,
    ),
  );
  if (upgrade) {
    server.on("upgrade", (request, socket, head) =>
      upgrade(request, socket, head, "http://" + getHost()),
    );
  }
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    base: origin + prefix,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

module.exports = { serve, createHandler, audioTypes };
