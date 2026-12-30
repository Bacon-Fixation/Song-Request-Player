const { createHash, randomUUID } = require("node:crypto");

const monitorOff = "OBS_MONITORING_TYPE_NONE";
const monitorOn = "OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT";
const monitorOnly = "OBS_MONITORING_TYPE_MONITOR_ONLY";
const hash = (value) => createHash("sha256").update(value).digest("base64");

function openObsConnection(
  { port, password, connect = (url) => new WebSocket(url) },
  onDisconnect,
) {
  const socket = connect("ws://127.0.0.1:" + port);
  const ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  let identified = false;
  let ended = false;
  let pending;
  const timeout = () => finish(new Error("OBS WebSocket did not respond."));
  const handshakeTimer = setTimeout(timeout, 3000);
  handshakeTimer.unref();

  function finish(error, retry = true) {
    if (ended) return;
    ended = true;
    error.retry = retry;
    identified = false;
    clearTimeout(handshakeTimer);
    clearTimeout(pending?.timer);
    pending?.reject(error);
    pending = undefined;
    ready.reject(error);
    socket.close();
    onDisconnect(error, retry);
  }

  async function request(requestType, requestData) {
    await ready.promise;
    if (ended) throw new Error("OBS WebSocket disconnected.");
    const requestId = randomUUID();
    const response = Promise.withResolvers();
    const timer = setTimeout(timeout, 3000);
    timer.unref();
    pending = { requestId, requestType, timer, ...response };
    try {
      socket.send(
        JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }),
      );
    } catch {
      finish(new Error("OBS WebSocket disconnected while sending a request."));
    }
    return response.promise;
  }

  socket.addEventListener("message", ({ data }) => {
    if (ended) return;
    try {
      const { op, d } = JSON.parse(data);
      if (op === 0 && !identified) {
        const identify = { rpcVersion: 1, eventSubscriptions: 0 };
        if (d.authentication) {
          if (!password)
            return finish(
              new Error(
                "Save the OBS WebSocket password in Playback settings.",
              ),
              false,
            );
          const { salt, challenge } = d.authentication;
          identify.authentication = hash(hash(password + salt) + challenge);
        }
        socket.send(JSON.stringify({ op: 1, d: identify }));
      } else if (op === 2 && !identified) {
        identified = true;
        clearTimeout(handshakeTimer);
        ready.resolve();
      } else if (op === 7 && pending && d.requestId === pending.requestId) {
        const response = pending;
        pending = undefined;
        clearTimeout(response.timer);
        if (d.requestStatus?.result) response.resolve(d.responseData);
        else if (d.requestStatus?.code === 207) {
          response.reject(
            Object.assign(
              new Error(
                "OBS is still starting. Checking again after the scene loads.",
              ),
              { starting: true },
            ),
          );
        } else {
          response.reject(
            new Error(
              "OBS rejected " +
                response.requestType +
                " for the saved audio input.",
            ),
          );
        }
      }
    } catch {
      finish(new Error("OBS returned an invalid WebSocket response."));
    }
  });
  socket.addEventListener("close", ({ code }) => {
    if (code === 4009)
      finish(new Error("OBS rejected the saved WebSocket password."), false);
    else
      finish(
        new Error(
          identified
            ? "OBS WebSocket disconnected."
            : "Could not connect to OBS WebSocket. Check the saved port and server settings.",
        ),
      );
  });
  socket.addEventListener("error", () => {
    finish(
      new Error(
        "Could not connect to OBS WebSocket. Check the saved port and server settings.",
      ),
    );
  });

  return {
    request,
    get connected() {
      return identified;
    },
    close: () => finish(new Error("OBS monitoring stopped."), false),
  };
}

// Only take ownership of a monitor setting that we actually suppress. Never
// touch input mute, volume, tracks, or a source that is Monitor Only.
function createDiscordObsMonitor({
  inputName,
  port,
  password,
  publish,
  connect,
  retryDelay = 5000,
}) {
  let desired = false,
    owned = false,
    busy = false,
    closed = false;
  let error = "",
    status = "",
    retry,
    task;
  function notify() {
    if (!closed) publish();
  }
  function schedule() {
    if (closed || retry || (!desired && !owned)) return;
    retry = setTimeout(() => {
      retry = undefined;
      void run();
    }, retryDelay);
    retry.unref?.();
  }
  async function reconcile() {
    if (!inputName || busy || (!desired && !owned)) return;
    busy = true;
    const target = desired;
    error = "";
    let connection;
    const source = { inputName };
    try {
      connection = openObsConnection({ port, password, connect }, () => {});
      const settings = await connection.request("GetInputSettings", source);
      if (
        ![
          "browser_source",
          "wasapi_input_capture",
          "wasapi_process_output_capture",
        ].includes(settings?.inputKind)
      ) {
        throw new Error(
          "Choose a dedicated OBS Browser Source or Audio Input Capture for music.",
        );
      }
      const mode = (
        await connection.request("GetInputAudioMonitorType", source)
      )?.monitorType;
      if (target) {
        if (mode === monitorOnly)
          throw new Error(
            "Set the OBS music source to Monitor and Output first; Monitor Only would lose stream audio.",
          );
        if (mode !== monitorOff && mode !== monitorOn)
          throw new Error("Unknown OBS monitor mode.");
        const { inputMuted } = await connection.request("GetInputMute", source);
        const { inputAudioTracks } = await connection.request(
          "GetInputAudioTracks",
          source,
        );
        if (inputMuted || !Object.values(inputAudioTracks ?? {}).includes(true))
          throw new Error(
            "The OBS music source must be unmuted and assigned to an output track.",
          );
        if (mode === monitorOn) {
          // Record ownership before sending so a lost response can still be restored.
          owned = true;
          await connection.request("SetInputAudioMonitorType", {
            ...source,
            monitorType: monitorOff,
          });
          if (
            (await connection.request("GetInputAudioMonitorType", source))
              ?.monitorType !== monitorOff
          )
            throw new Error("OBS did not disable music monitoring.");
        }
        status = "OBS music monitoring off; stream output unchanged.";
        schedule(); // Verify again if OBS restarts or its monitoring is changed.
      } else {
        if (owned && mode === monitorOff) {
          await connection.request("SetInputAudioMonitorType", {
            ...source,
            monitorType: monitorOn,
          });
          if (
            (await connection.request("GetInputAudioMonitorType", source))
              ?.monitorType !== monitorOn
          )
            throw new Error("OBS did not restore music monitoring.");
        }
        owned = false;
        status = "OBS music monitoring restored.";
      }
    } catch (failure) {
      error = failure.message;
      status = "";
      if (failure.retry !== false) schedule();
    } finally {
      connection?.close();
      busy = false;
      notify();
      if (target !== desired && !closed) void run();
    }
  }
  function run() {
    if (busy) return task;
    clearTimeout(retry);
    retry = undefined;
    task = reconcile();
    return task;
  }
  return {
    setDesired(value) {
      if (closed || desired === value) return;
      desired = value;
      if (!value && !owned && !busy) {
        error = "";
        status = "";
      }
      void run();
    },
    view: () => ({ configured: Boolean(inputName), status, error, busy }),
    async close() {
      desired = false;
      closed = true;
      clearTimeout(retry);
      await task;
      if (owned) await reconcile();
    },
  };
}
module.exports = { createDiscordObsMonitor };
