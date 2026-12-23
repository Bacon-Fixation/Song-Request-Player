const { discardBody } = require("./http-response.cjs");

const socketUrl = "wss://eventsub.wss.twitch.tv/ws";

class TwitchConfigurationError extends Error {}

function connectEventSub({
  type,
  label,
  status,
  ready,
  authorize,
  onEvent,
  fetcher,
  openSocket = (url) => new WebSocket(url),
}) {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  let auth;
  let primary;
  let replacement;
  let retryTimer;
  let delay = 1000;

  function retire(peer) {
    if (!peer || peer.retired) return;
    clearTimeout(peer.timeout);
    peer.retired = true;
    peer.controller.abort();
    peer.socket.close();
  }

  function stop() {
    lifetime.abort();
    clearTimeout(retryTimer);
    clearInterval(validation);
    retire(primary);
    retire(replacement);
    primary = replacement = auth = undefined;
  }

  function failure(error) {
    if (signal.aborted) return;
    if (error instanceof TwitchConfigurationError) {
      status(error.message);
      stop();
      return;
    }
    retire(primary);
    retire(replacement);
    primary = replacement = undefined;
    status("Reconnecting to Twitch " + label);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(start, delay);
    delay = Math.min(delay * 2, 60_000);
  }

  async function subscribe(peer, sessionId) {
    const { condition } = auth;
    const response = await fetcher(
      "https://api.twitch.tv/helix/eventsub/subscriptions",
      {
        method: "POST",
        redirect: "error",
        headers: { ...auth.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          type,
          version: "1",
          condition,
          transport: { method: "websocket", session_id: sessionId },
        }),
        signal: AbortSignal.any([
          peer.controller.signal,
          AbortSignal.timeout(8000),
        ]),
      },
    );
    await discardBody(response);
    if (response.status === 401 || response.status === 403) {
      throw new TwitchConfigurationError(
        "Twitch denied " + label + " access. Check the token and scopes.",
      );
    }
    if (response.status === 400 || response.status === 404) {
      throw new TwitchConfigurationError(
        "Twitch rejected the " +
          label +
          " subscription. Check the channel and selection.",
      );
    }
    if (!response.ok)
      throw new Error("Twitch could not create the EventSub subscription.");
    if (!peer.retired && !signal.aborted) {
      delay = 1000;
      status(ready, auth.identity);
    }
  }

  function connect(url, migrating = false) {
    const peer = { socket: openSocket(url), controller: new AbortController() };
    if (migrating) replacement = peer;
    else primary = peer;
    const resetTimeout = (seconds) => {
      clearTimeout(peer.timeout);
      peer.timeout = setTimeout(
        () => failure(new Error("Twitch EventSub connection timed out.")),
        seconds * 1000,
      );
    };
    resetTimeout(12);
    peer.socket.addEventListener(
      "message",
      ({ data }) => {
        if (peer.retired || signal.aborted || typeof data !== "string") return;
        let message;
        try {
          message = JSON.parse(data);
        } catch {
          return;
        }
        const { metadata, payload } = message ?? {};
        const session = payload?.session;
        if (peer.keepalive) resetTimeout(peer.keepalive);
        switch (metadata?.message_type) {
          case "session_welcome":
            if (peer.keepalive || typeof session?.id !== "string") return;
            peer.keepalive = Math.min(
              605,
              Math.max(
                15,
                (Number(session.keepalive_timeout_seconds) || 30) + 5,
              ),
            );
            resetTimeout(peer.keepalive);
            if (migrating) {
              retire(primary);
              primary = peer;
              replacement = undefined;
              status(ready, auth.identity);
            } else {
              subscribe(peer, session.id).catch((error) => {
                if (!peer.retired) failure(error);
              });
            }
            break;
          case "session_reconnect": {
            if (peer !== primary || replacement) return;
            const next = URL.parse(session?.reconnect_url);
            if (
              next?.protocol !== "wss:" ||
              next.host !== "eventsub.wss.twitch.tv" ||
              next.username ||
              next.password
            ) {
              failure(new Error("Invalid Twitch EventSub reconnect URL."));
            } else {
              try {
                connect(session.reconnect_url, true);
              } catch (error) {
                failure(error);
              }
            }
            break;
          }
          case "notification":
            if (
              peer === primary &&
              peer.keepalive &&
              metadata.subscription_type === type
            ) {
              Promise.resolve()
                .then(() => {
                  if (!signal.aborted)
                    return onEvent(payload?.event, auth, signal);
                })
                .catch(() => {});
            }
            break;
          case "revocation":
            failure(
              new TwitchConfigurationError(
                "Twitch revoked access. Check the token and retry.",
              ),
            );
            break;
        }
      },
      { signal: peer.controller.signal },
    );
    peer.socket.addEventListener(
      "close",
      () => {
        if (peer.retired || signal.aborted) return;
        if (peer === primary && replacement) {
          retire(peer);
          primary = undefined;
          return;
        }
        failure(new Error("Twitch EventSub disconnected."));
      },
      { signal: peer.controller.signal },
    );
  }

  async function validate() {
    return authorize(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
  }

  async function start() {
    if (signal.aborted) return;
    status("Connecting to Twitch " + label);
    try {
      const authorized = await validate();
      if (signal.aborted) return;
      auth = authorized;
      connect(socketUrl);
    } catch (error) {
      failure(error);
    }
  }

  const validation = setInterval(() => {
    if (primary?.keepalive)
      validate().catch((error) => {
        if (error instanceof TwitchConfigurationError) failure(error);
      });
  }, 55 * 60_000);
  validation.unref();
  start();
  return stop;
}

module.exports = { connectEventSub, TwitchConfigurationError };
