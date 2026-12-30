const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");
const { createDiscordObsMonitor } = require("../src/discord-obs-monitor.cjs");

const off = "OBS_MONITORING_TYPE_NONE";
const on = "OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT";

function setup({
  inputKind = "wasapi_input_capture",
  initial = on,
  requirePassword = true,
  inputMuted = false,
  tracks = { 1: true },
  applyChanges = true,
  starting = false,
  dropOnWrite = false,
  retryDelay = 1000,
} = {}) {
  let mode = initial;
  const commands = [];
  const sockets = [];
  function connect(url) {
    assert.equal(url, "ws://127.0.0.1:4455");
    const socket = new EventTarget();
    sockets.push(socket);
    const reply = (op, d) =>
      queueMicrotask(() => {
        socket.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify({ op, d }) }),
        );
      });
    socket.close = () => socket.dispatchEvent(new Event("close"));
    socket.send = (payload) => {
      const { op, d } = JSON.parse(payload);
      if (op === 1) {
        const digest = (value) =>
          createHash("sha256").update(value).digest("base64");
        assert.equal(
          d.authentication,
          digest(digest("secretsalt") + "challenge"),
        );
        reply(2, {});
        return;
      }
      assert.equal(op, 6);
      assert.equal(d.requestData.inputName, "Music Cable");
      commands.push(d.requestType);
      let responseData;
      switch (d.requestType) {
        case "GetInputSettings":
          responseData = {
            inputKind,
            inputSettings: { device_id: "music-test-device" },
          };
          break;
        case "GetInputMute":
          responseData = { inputMuted };
          break;
        case "GetInputAudioTracks":
          responseData = { inputAudioTracks: tracks };
          break;
        case "GetInputAudioMonitorType":
          responseData = { monitorType: mode };
          break;
        case "SetInputAudioMonitorType":
          if (applyChanges) mode = d.requestData.monitorType;
          if (dropOnWrite) {
            dropOnWrite = false;
            socket.close();
            return;
          }
          break;
        default:
          assert.fail("Unexpected OBS request");
      }
      const requestStatus = starting
        ? { result: false, code: 207 }
        : { result: true };
      reply(7, { requestId: d.requestId, requestStatus, responseData });
    };
    reply(0, { authentication: { salt: "salt", challenge: "challenge" } });
    return socket;
  }
  const monitor = createDiscordObsMonitor({
    inputName: "Music Cable",
    port: 4455,
    password: requirePassword ? "secret" : "",
    connect,
    retryDelay,
    publish() {},
  });
  return { monitor, commands, sockets, mode: () => mode };
}

async function settled(monitor) {
  for (let i = 0; i < 100 && monitor.view().busy; i++) await wait(5);
  assert.equal(monitor.view().busy, false);
}

test("OBS monitoring is suppressed and restored without changing mute or tracks", async (t) => {
  const { monitor, commands, mode } = setup();
  t.after(() => monitor.close());
  monitor.setDesired(true);
  await settled(monitor);
  assert.equal(mode(), off);
  monitor.setDesired(false);
  await settled(monitor);
  assert.equal(mode(), on);
  assert.equal(
    commands.filter((c) => c === "SetInputAudioMonitorType").length,
    2,
  );
  assert.ok(!commands.includes("SetInputMute"));
});

test("already disabled OBS monitoring remains disabled on return to normal", async (t) => {
  const { monitor, commands, mode } = setup({ initial: off });
  t.after(() => monitor.close());
  monitor.setDesired(true);
  await settled(monitor);
  monitor.setDesired(false);
  await settled(monitor);
  assert.equal(mode(), off);
  assert.ok(!commands.includes("SetInputAudioMonitorType"));
});

test("monitor-only or unassigned OBS sources are never modified", async (t) => {
  for (const options of [
    { initial: "OBS_MONITORING_TYPE_MONITOR_ONLY" },
    { tracks: { 1: false } },
    { inputMuted: true },
  ]) {
    const { monitor, commands } = setup(options);
    t.after(() => monitor.close());
    monitor.setDesired(true);
    await settled(monitor);
    assert.ok(monitor.view().error);
    assert.ok(!commands.includes("SetInputAudioMonitorType"));
  }
});

test("closing while Discord monitoring is active restores OBS monitoring", async () => {
  const { monitor, mode } = setup();
  monitor.setDesired(true);
  await settled(monitor);
  assert.equal(mode(), off);
  await monitor.close();
  assert.equal(mode(), on);
});

test("OBS missing password stops automatic retries until monitoring is explicitly retried", async (t) => {
  const { monitor, sockets } = setup({ requirePassword: false, retryDelay: 10 });
  t.after(() => monitor.close());
  monitor.setDesired(true);
  await settled(monitor);
  assert.match(monitor.view().error, /password/);
  await wait(40);
  assert.equal(sockets.length, 1);
  monitor.setDesired(false);
  monitor.setDesired(true);
  await settled(monitor);
  assert.equal(sockets.length, 2);
});
