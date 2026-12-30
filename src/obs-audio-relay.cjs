const { randomBytes } = require("node:crypto");
const { readFile, writeFile } = require("node:fs/promises");
const { join } = require("node:path");

async function readKey(directory) {
  const file = join(directory, "obs-audio-key");
  try {
    const key = (await readFile(file, "utf8")).trim();
    if (/^[a-f\d]{48}$/.test(key)) return key;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const key = randomBytes(24).toString("hex");
  await writeFile(file, key + "\n", { mode: 0o600 });
  return key;
}

function createObsAudioRelay(
  listenerKey,
  playerOrigin,
  WebSocketServer = require("ws").WebSocketServer,
) {
  const publisherKey = randomBytes(24).toString("hex");
  const packetBytes = 8192;
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: packetBytes,
  });
  const peers = { publisher: null, listener: null };
  let forwarding = false;
  const responsive = new WeakSet();
  const heartbeat = setInterval(() => {
    for (const client of server.clients) {
      if (!responsive.delete(client)) client.terminate();
      else client.ping();
    }
  }, 10_000);
  heartbeat.unref();
  const path = "/obs/audio-relay";
  function send(connection, payload) {
    if (connection?.readyState === 1) connection.send(payload);
  }

  function upgrade(request, socket, head, origin) {
    const url = URL.parse(request.url, origin);
    const role = url?.searchParams.get("role");
    const key = url?.searchParams.get("key");
    const expectedKey = role === "publisher" ? publisherKey : listenerKey;
    const expectedOrigin = role === "publisher" ? playerOrigin : origin;
    if (
      request.headers.host !== new URL(origin).host ||
      url?.pathname !== path ||
      !Object.hasOwn(peers, role) ||
      key !== expectedKey ||
      request.headers.origin !== expectedOrigin
    ) {
      socket.destroy();
      return;
    }
    server.handleUpgrade(request, socket, head, (connection) => {
      // Even a rejected duplicate can emit an error during the close handshake.
      connection.on("error", () => connection.terminate());
      if (peers[role]) {
        connection.close(1013, "Audio source already connected");
        return;
      }
      const otherRole = role === "publisher" ? "listener" : "publisher";
      peers[role] = connection;
      responsive.add(connection);
      connection.on("pong", () => responsive.add(connection));
      connection.on("close", () => {
        if (peers[role] !== connection) return;
        peers[role] = null;
        forwarding = false;
        send(peers[otherRole], "reset");
      });
      connection.on("message", (bytes, binary) => {
        if (role === "publisher") {
          const listener = peers.listener;
          if (
            binary &&
            bytes.length === packetBytes &&
            listener?.readyState === 1 &&
            listener.bufferedAmount < packetBytes * 4
          ) {
            listener.send(bytes, { binary: true });
            forwarding = true;
          }
        } else if (!binary && forwarding) {
          const status = bytes.toString();
          if (status === "playing" || status === "buffering")
            send(peers.publisher, status);
        }
      });
      if (peers.publisher && peers.listener) send(peers.publisher, "paired");
    });
  }

  return {
    listenerKey,
    publisherUrl: (origin) =>
      origin.replace(/^http:/, "ws:") +
      path +
      "?role=publisher&key=" +
      publisherKey,
    upgrade,
    close() {
      clearInterval(heartbeat);
      for (const client of server.clients) client.terminate();
      server.close();
    },
  };
}

module.exports = { createObsAudioRelay, readKey };
