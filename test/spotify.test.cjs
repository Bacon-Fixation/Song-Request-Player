const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { createSpotify } = require("../src/spotify.cjs");
const { createRequests } = require("../src/requests.cjs");
const { parseTrack } = require("../src/links.cjs");

const first = "1234567890123456789012";
const second = "2345678901234567890123";
const playlistId = "3456789012345678901234";
const track = (id) => parseTrack(`https://open.spotify.com/track/${id}`);

test("Spotify PKCE sign-in rejects a wrong state and exports Spotify entries in queue order", async (t) => {
  const calls = [];
  let authorization;
  const server = Object.assign(new EventEmitter(), {
    listen: (port, host) => {
      assert.equal(port, 43827);
      assert.equal(host, "127.0.0.1");
      queueMicrotask(() => server.emit("listening"));
    },
    close() {},
    closeAllConnections() {},
  });
  function visit(url) {
    let status = 200;
    server.emit(
      "request",
      {
        method: "GET",
        url: url.pathname + url.search,
        headers: { host: url.host },
      },
      {
        setHeader() {},
        writeHead(code) {
          status = code;
          return this;
        },
        end(_text, done) {
          done?.();
        },
      },
    );
    return status;
  }
  const spotify = createSpotify({
    clientId: "sample-client",
    makeServer: () => server,
    async openBrowser(url) {
      authorization = new URL(url).searchParams;
      const callback = new URL(authorization.get("redirect_uri"));
      assert.equal(callback.href, "http://127.0.0.1:43827/spotify/callback");
      callback.search = new URLSearchParams({ code: "wrong", state: "wrong" });
      assert.equal(visit(callback), 400);
      callback.search = new URLSearchParams({
        code: "authorization-code",
        state: authorization.get("state"),
      });
      assert.equal(visit(callback), 200);
    },
    async fetcher(url, options) {
      const path = new URL(url).pathname;
      if (path === "/api/token") {
        assert.equal(options.body.get("code"), "authorization-code");
        assert.equal(
          options.body.get("redirect_uri"),
          authorization.get("redirect_uri"),
        );
        assert.equal(
          createHash("sha256")
            .update(options.body.get("code_verifier"))
            .digest("base64url"),
          authorization.get("code_challenge"),
        );
        return Response.json({ access_token: "test-token", expires_in: 3600 });
      }
      assert.equal(options.headers.Authorization, "Bearer test-token");
      calls.push([path, JSON.parse(options.body)]);
      return Response.json(
        path === "/v1/me/playlists"
          ? { id: playlistId }
          : { snapshot_id: "snapshot" },
      );
    },
  });
  t.after(spotify.disconnect);
  await spotify.connect();
  assert.equal(spotify.connected(), true);
  const youtube = parseTrack("https://youtu.be/abcdefghijk");
  const entries = [
    { track: youtube, original: track(first) },
    { track: youtube },
    ...Array.from({ length: 100 }, () => ({ track: track(second) })),
  ];
  const result = await spotify.exportPlaylist(entries, "Queue snapshot");
  assert.deepEqual(calls[0], [
    "/v1/me/playlists",
    { name: "Queue snapshot", public: false },
  ]);
  assert.equal(calls[1][0], `/v1/playlists/${playlistId}/items`);
  assert.equal(calls[1][1].uris.length, 100);
  assert.equal(calls[1][1].uris[0], `spotify:track:${first}`);
  assert.deepEqual(calls[2][1].uris, [`spotify:track:${second}`]);
  assert.deepEqual(result, {
    id: playlistId,
    url: `https://open.spotify.com/playlist/${playlistId}`,
    added: 101,
    total: 101,
    omitted: 1,
  });
});

test("request service selection routes searches and matches submitted links", async () => {
  const youtube = {
    search: async () => [parseTrack("https://youtu.be/abcdefghijk")],
  };
  const spotify = {
    connected: () => false,
    search: async (query) => {
      assert.equal(query, "Artist Song");
      return [track(first)];
    },
  };
  const queue = {
    limits: {},
    state: { pending: [] },
    checkCapacity() {},
    addTrack(item) {
      return item;
    },
  };
  const requests = createRequests(
    queue,
    youtube,
    spotify,
    undefined,
    async () => Response.error(),
  );
  const user = { source: "desktop", id: "host" };
  assert.equal((await requests.add("Artist Song", user)).provider, "youtube");
  assert.equal(
    (await requests.add("spotify: Artist Song", user)).url,
    track(first).url,
  );
  assert.equal(
    (await requests.add(track(second).url, user)).provider,
    "spotify",
  );
  assert.equal(
    (await requests.add("Artist Song", user, "spotify")).provider,
    "spotify",
  );
  await assert.rejects(
    requests.add(track(second).url, user, "youtube"),
    /YouTube track link/,
  );
  await assert.rejects(
    requests.add("Artist Song", user, "soundcloud"),
    /SoundCloud track link/,
  );
});
