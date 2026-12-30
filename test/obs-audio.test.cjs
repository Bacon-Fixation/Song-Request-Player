const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { EventEmitter } = require("node:events");
const { createObsAudioRelay } = require("../src/obs-audio-relay.cjs");

test("OBS audio relay accepts only its local origins and keys, and resets on listener loss", (t) => {
  class Server {
    clients = new Set();
    handleUpgrade(_request, socket, _head, ready) {
      this.clients.add(socket.connection);
      ready(socket.connection);
    }
    close() {}
  }
  function socket() {
    const connection = new EventEmitter();
    connection.readyState = 1;
    connection.bufferedAmount = 0;
    connection.messages = [];
    connection.send = (payload) => connection.messages.push(payload);
    connection.terminate = () => connection.emit("close");
    connection.close = () => connection.emit("close");
    return {
      connection,
      destroy() {
        this.rejected = true;
      },
    };
  }

  const player = "http://127.0.0.1:5001";
  const obs = "http://127.0.0.1:43828";
  const relay = createObsAudioRelay("listener-key", player, Server);
  t.after(relay.close);
  function upgrade(url, origin) {
    const stream = socket();
    relay.upgrade(
      { url, headers: { origin, host: new URL(obs).host } },
      stream,
      null,
      obs,
    );
    return stream;
  }
  const listenerUrl = "/obs/audio-relay?role=listener&key=listener-key";
  assert.equal(upgrade(listenerUrl, "https://example.test").rejected, true);
  assert.equal(
    upgrade(listenerUrl.replace("listener-key", "wrong"), obs).rejected,
    true,
  );
  const publisher = upgrade(
    relay.publisherUrl(obs).replace("ws:", "http:"),
    player,
  ).connection;
  const listener = upgrade(listenerUrl, obs).connection;
  assert.deepEqual(publisher.messages, ["paired"]);
  const duplicate = upgrade(listenerUrl, obs).connection;
  assert.doesNotThrow(() => duplicate.emit("error", new Error("Close handshake failed")));

  listener.emit("message", Buffer.from("playing"), false);
  listener.emit("message", Buffer.alloc(8192), true);
  publisher.emit("message", Buffer.alloc(1), true);
  const packet = Buffer.alloc(8192);
  publisher.emit("message", packet, true);
  listener.emit("message", Buffer.from("playing"), false);
  listener.emit("close");
  assert.deepEqual(publisher.messages, ["paired", "playing", "reset"]);
  assert.deepEqual(listener.messages, [packet]);
});

test("player mute affects only local output and survives OBS reconnect", async () => {
  const source = readFileSync(
    join(__dirname, "../src/ui/stream-audio.js"),
    "utf8",
  );
  let receive;
  let disconnect;
  const create = runInNewContext(
    source +
      `
    connectObsAudio = (_url, onMessage, reset) => register(onMessage, reset);
    createStreamAudioOutput;
  `,
    {
      document: {
        getElementById() {
          return null;
        },
      },
      AudioWorkletNode: class {
        port = {};
        connect() {}
      },
      clearTimeout,
      register(onMessage, reset) {
        receive = onMessage;
        disconnect = reset;
      },
    },
  );
  const stream = { connect() {} };
  const gain = {
    gains: [],
    setTargetAtTime(value) {
      this.gains.push(value);
    },
  };
  const host = {
    gain,
    connect(destination) {
      this.destination = destination;
    },
  };
  const context = {
    destination: {},
    sampleRate: 48000,
    createGain: () => nextGain.shift(),
    audioWorklet: { addModule: async () => {} },
  };
  const nextGain = [host, stream];
  const output = create(context, "ws://localhost", () => {});
  await new Promise(setImmediate);
  assert.equal(output.stream, stream);
  assert.equal(host.destination, context.destination);
  output.mute(true);
  assert.deepEqual(gain.gains, []);
  receive("paired");
  receive("playing");
  output.mute(true);
  assert.deepEqual(gain.gains, [0]);
  assert.equal(output.state().muted, true);
  disconnect();
  assert.deepEqual(gain.gains, [0]);
  assert.equal(output.state().muted, true);
  assert.equal(output.state().listening, false);
  receive("paired");
  receive("playing");
  assert.deepEqual(gain.gains, [0]);
  assert.equal(output.state().muted, true);
  output.mute(false);
  assert.deepEqual(gain.gains, [0, 1]);
  assert.equal(output.state().muted, false);
  output.muteDiscord(true);
  assert.equal(gain.gains.at(-1), 0);
  assert.equal(output.state().discordMuted, true);
  output.mute(true);
  output.muteDiscord(false);
  assert.equal(gain.gains.at(-1), 0); // preserve the manually muted host
  output.mute(false);
  assert.equal(gain.gains.at(-1), 1);
  disconnect();
  output.muteDiscord(true); // Discord does not need an OBS browser-source listener
  assert.equal(gain.gains.at(-1), 0);
  output.muteDiscord(false);
  assert.equal(gain.gains.at(-1), 1);
});
