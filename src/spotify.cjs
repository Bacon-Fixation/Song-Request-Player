const { discardBody } = require("./http-response.cjs");
const { createHash, randomBytes } = require("node:crypto");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { parseTrack } = require("./links.cjs");

const callbackPath = "/spotify/callback";
const callbackPort = 43827;
const callbackHost = "127.0.0.1";
const redirectUri = `http://${callbackHost}:${callbackPort}${callbackPath}`;
const spotifyId = /^[A-Za-z0-9]{22}$/;

function playlistTracks(entries) {
  return entries.flatMap((entry) => {
    const track = [entry.track, entry.original].find(
      (item) => item?.provider === "spotify",
    );
    if (!track) return [];
    try {
      const url = new URL(parseTrack(track.url).url);
      const id = url.pathname.split("/").at(-1);
      return url.hostname === "open.spotify.com" && spotifyId.test(id)
        ? [`spotify:track:${id}`]
        : [];
    } catch {
      return [];
    }
  });
}

function playlistUrl(id) {
  if (typeof id !== "string" || !spotifyId.test(id))
    throw new Error("Spotify returned an invalid playlist ID.");
  return `https://open.spotify.com/playlist/${id}`;
}

async function authorize(clientId, openBrowser, signal, makeServer) {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const server = makeServer();
  try {
    server.listen(callbackPort, callbackHost);
    try {
      await once(server, "listening", { signal });
    } catch (error) {
      if (error.code === "EADDRINUSE")
        throw new Error(
          `Spotify sign-in port ${callbackPort} is already in use. Close the app using it and try again.`,
        );
      throw error;
    }
    const host = `${callbackHost}:${callbackPort}`;
    const destination = new URL("https://accounts.spotify.com/authorize");
    destination.search = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      scope:
        "playlist-modify-private playlist-read-private playlist-read-collaborative",
    });
    const result = await new Promise((resolve, reject) => {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
      const onAbort = () =>
        reject(
          new Error(
            "Spotify sign-in expired or was canceled. Try connecting again.",
          ),
        );
      if (timeout.aborted) return onAbort();
      timeout.addEventListener("abort", onAbort, { once: true });
      const finish = (error, code) => {
        timeout.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(code);
      };
      server.on("request", (request, response) => {
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        const target = request.url || "";
        const params = new URLSearchParams(
          target.slice(callbackPath.length + 1),
        );
        if (
          request.method !== "GET" ||
          request.headers.host !== host ||
          !target.startsWith(callbackPath + "?") ||
          params.get("state") !== state
        ) {
          response.writeHead(400).end("Invalid Spotify sign-in response.");
          return;
        }
        const code = params.get("code");
        response.end(
          code
            ? "Authorization received. Return to Song Request Player."
            : "Spotify sign-in was canceled.",
          () => {
            finish(
              code ? null : new Error("Spotify sign-in was canceled."),
              code,
            );
          },
        );
      });
      Promise.resolve()
        .then(() => openBrowser(destination.href))
        .catch(() => finish(new Error("Could not open Spotify sign-in.")));
    });
    return { code: result, verifier, redirectUri };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function createSpotify({
  clientId,
  openBrowser,
  fetcher = fetch,
  makeServer = createServer,
  sessionStore,
  savedRefreshToken,
  initiallyEnabled = true,
} = {}) {
  let token = savedRefreshToken
    ? { refresh: savedRefreshToken, expires: 0 }
    : undefined;
  let connecting;
  let refresh;
  let sessionGeneration = 0;
  let enabled = initiallyEnabled;
  let activity = new AbortController();
  if (!enabled) activity.abort();

  function setEnabled(value) {
    if (enabled === value) return;
    enabled = value;
    if (enabled) activity = new AbortController();
    else {
      activity.abort();
      connecting?.abort();
    }
  }

  async function request(url, options) {
    try {
      return await fetcher(url, {
        ...options,
        redirect: "error",
        signal: options?.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(12_000)])
          : AbortSignal.timeout(12_000),
      });
    } catch {
      throw new Error("Spotify could not be reached. Try again.");
    }
  }

  async function tokenRequest(params) {
    const response = await request("https://accounts.spotify.com/api/token", {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, ...params }),
    });
    if (!response.ok) {
      await discardBody(response);
      throw new Error(
        "Spotify authorization failed. Check the client ID and reconnect.",
      );
    }
    const data = await response.json();
    if (
      typeof data.access_token !== "string" ||
      !Number.isFinite(data.expires_in)
    )
      throw new Error("Spotify returned an invalid session.");
    return {
      access: data.access_token,
      refresh: data.refresh_token,
      expires: Date.now() + data.expires_in * 1000,
    };
  }

  async function connect() {
    if (!clientId)
      throw new Error(
        "Set the Spotify Client ID in Settings, save, and restart first.",
      );
    if (connecting)
      throw new Error("Spotify sign-in is already open in your browser.");
    setEnabled(true);
    connecting = new AbortController();
    const generation = sessionGeneration;
    try {
      const { code, verifier, redirectUri } = await authorize(
        clientId,
        openBrowser,
        connecting.signal,
        makeServer,
      );
      const session = await tokenRequest({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      });
      connecting.signal.throwIfAborted();
      if (sessionStore) {
        if (!session.refresh)
          throw new Error(
            "Spotify did not return a refresh token. Connect again.",
          );
        await sessionStore.save(session.refresh);
      }
      // Keep a successfully saved login even if a pause occurs during the save.
      if (generation !== sessionGeneration)
        throw new Error("Spotify sign-in was cleared.");
      token = session;
      connecting.signal.throwIfAborted();
    } finally {
      connecting = undefined;
    }
  }

  async function resume() {
    const wasEnabled = enabled;
    setEnabled(true);
    try {
      if (token) await accessToken();
      else await connect();
    } catch (error) {
      if (!wasEnabled) setEnabled(false);
      throw error;
    }
  }

  async function accessToken() {
    if (!enabled || !token)
      throw new Error("Connect Spotify in Song Request Player first.");
    if (token.expires > Date.now() + 30_000) return token.access;
    if (!token.refresh)
      throw new Error("Reconnect Spotify to renew the session.");
    const previous = token;
    if (refresh?.previous === previous) return refresh.result;
    const operation = { previous };
    refresh = operation;
    operation.result = tokenRequest({
      grant_type: "refresh_token",
      refresh_token: previous.refresh,
    })
      .then(async (next) => {
        if (token !== previous)
          throw new Error(
            "Spotify was disconnected. Connect again to continue.",
          );
        const renewed = { ...next, refresh: next.refresh || previous.refresh };
        if (renewed.refresh !== previous.refresh) {
          await sessionStore?.save(renewed.refresh);
          if (token !== previous)
            throw new Error(
              "Spotify was disconnected. Connect again to continue.",
            );
        }
        token = renewed;
        return next.access;
      })
      .finally(() => {
        if (refresh === operation) refresh = undefined;
      });
    return operation.result;
  }

  async function api(path, body) {
    const signal = activity.signal;
    const access = await accessToken();
    if (signal.aborted || !enabled)
      throw new Error("Spotify is disconnected. Connect again to continue.");
    const response = await request(`https://api.spotify.com/v1/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (signal.aborted) {
      await discardBody(response);
      throw new Error("Spotify is disconnected. Connect again to continue.");
    }
    if (response.ok) return response.json();
    await discardBody(response);
    if (response.status === 401) {
      if (token) token.expires = 0;
      throw new Error(
        "Spotify authorization expired. Retry or reconnect Spotify.",
      );
    }
    if (response.status === 403)
      throw new Error(
        "Spotify denied access. Check the app owner’s Premium subscription and the app’s user allowlist.",
      );
    if (response.status === 429)
      throw new Error("Spotify is rate-limiting requests. Try again later.");
    throw new Error(`Spotify returned HTTP ${response.status}.`);
  }

  function toTrack(item) {
    if (
      !item ||
      !spotifyId.test(item.id || "") ||
      item.is_playable === false ||
      typeof item.name !== "string"
    )
      return null;
    const artists = (item.artists || [])
      .map((artist) => artist.name)
      .filter(Boolean);
    const track = parseTrack(`https://open.spotify.com/track/${item.id}`);
    return {
      ...track,
      title: [artists.join(", "), item.name].filter(Boolean).join(" - "),
      songTitle: item.name,
      artists,
      album: item.album?.name,
      explicit: typeof item.explicit === "boolean" ? item.explicit : undefined,
    };
  }

  async function search(query) {
    if (query.length < 2 || query.length > 160)
      throw new Error("Enter a song title between 2 and 160 characters.");
    const params = new URLSearchParams({ q: query, type: "track", limit: "5" });
    const { tracks } = await api(`search?${params}`);
    return (tracks?.items || []).map(toTrack).filter(Boolean);
  }

  async function inspect(track) {
    if (!enabled || !token) return track;
    try {
      const id = new URL(track.url).pathname.split("/").at(-1);
      if (spotifyId.test(id))
        return toTrack(await api(`tracks/${id}`)) || track;
    } catch {
      // Link requests still work when metadata is unavailable.
    }
    return track;
  }

  async function readPlaylist(id, limit) {
    const tracks = [];
    for (let offset = 0; offset < limit; offset += 50) {
      let page;
      try {
        page = await api(`playlists/${id}/items?limit=50&offset=${offset}`);
      } catch (error) {
        if (error.message.startsWith("Spotify denied access")) {
          throw new Error(
            "Spotify denied playlist access. Reconnect Spotify and use a playlist you own or collaborate on.",
          );
        }
        throw error;
      }
      for (const entry of page.items ?? []) {
        const item = entry.item ?? entry.track;
        if (entry.is_local || item?.is_local || item?.type !== "track")
          continue;
        const track = toTrack(item);
        if (track) tracks.push(track);
      }
      if (!page.next) break;
    }
    return tracks;
  }

  async function exportPlaylist(entries, name) {
    const uris = playlistTracks(entries);
    if (!uris.length)
      throw new Error(
        "Add a Spotify track to the queue before creating a Spotify playlist.",
      );
    const playlist = await api("me/playlists", { name, public: false });
    const url = playlistUrl(playlist.id);
    let added = 0;
    try {
      while (added < uris.length) {
        const batch = uris.slice(added, added + 100);
        await api(`playlists/${playlist.id}/items`, { uris: batch });
        added += batch.length;
      }
    } catch (error) {
      return {
        id: playlist.id,
        url,
        added,
        total: uris.length,
        omitted: entries.length - uris.length,
        warning: error.message,
      };
    }
    return {
      id: playlist.id,
      url,
      added,
      total: uris.length,
      omitted: entries.length - uris.length,
    };
  }

  return {
    connect,
    resume,
    setEnabled,
    pause: () => setEnabled(false),
    hasSession: () => Boolean(token),
    search,
    inspect,
    exportPlaylist,
    readPlaylist,
    connected: () => enabled && Boolean(token),
    close: () => {
      sessionGeneration++;
      setEnabled(false);
      connecting?.abort();
      token = undefined;
    },
    async disconnect() {
      sessionGeneration++;
      setEnabled(false);
      connecting?.abort();
      token = undefined;
      await sessionStore?.clear();
    },
  };
}

module.exports = { createSpotify, playlistUrl, redirectUri };
