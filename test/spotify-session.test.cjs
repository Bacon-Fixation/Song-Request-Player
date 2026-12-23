const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { createSpotify } = require("../src/spotify.cjs");
const { spotifySessionStore } = require("../src/spotify-session.cjs");

test("Spotify restores a saved refresh token, persists rotation, and forgets it on disconnect", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "srp-spotify-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "spotify-session.json");
  const vault = new Map();
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => {
      const handle = "ciphertext-" + vault.size;
      vault.set(handle, value);
      return Buffer.from(handle);
    },
    decryptStringAsync: async (buffer) => ({
      result: vault.get(buffer.toString()),
    }),
  };
  const first = spotifySessionStore(file, safeStorage, "client");
  await first.save("refresh-original");
  assert.doesNotMatch(await readFile(file, "utf8"), /refresh-original/);
  assert.equal(
    await spotifySessionStore(file, safeStorage, "other").load(),
    undefined,
  );
  const store = spotifySessionStore(file, safeStorage, "client");
  let renewals = 0;
  const spotify = createSpotify({
    clientId: "client",
    sessionStore: store,
    savedRefreshToken: await store.load(),
    fetcher: async (url, options) => {
      if (url.includes("/api/token")) {
        ++renewals;
        assert.equal(options.body.get("refresh_token"), "refresh-original");
        return Response.json({
          access_token: "access",
          expires_in: 3600,
          refresh_token: "refresh-rotated",
        });
      }
      assert.equal(options.headers.Authorization, "Bearer access");
      return Response.json({ tracks: { items: [] } });
    },
  });
  assert.equal(spotify.connected(), true);
  await Promise.all([spotify.search("Example"), spotify.search("Example 2")]);
  assert.equal(renewals, 1);
  spotify.close();
  assert.equal(await store.load(), "refresh-rotated");
  const reopened = createSpotify({
    clientId: "client",
    sessionStore: store,
    savedRefreshToken: await store.load(),
  });
  await reopened.disconnect();
  assert.equal(await store.load(), undefined);
});

test("Spotify pauses without clearing authorization and resumes without OAuth", async () => {
  let saved = "refresh-original";
  let requests = 0;
  let clears = 0;
  const sessionStore = {
    save: async (value) => {
      saved = value;
    },
    clear: async () => {
      saved = undefined;
      ++clears;
    },
  };
  const options = {
    clientId: "client",
    sessionStore,
    initiallyEnabled: false,
    savedRefreshToken: saved,
    fetcher: async (url) => {
      ++requests;
      return url.includes("/api/token")
        ? Response.json({
            access_token: "access",
            expires_in: 3600,
            refresh_token: "refresh-rotated",
          })
        : Response.json({ tracks: { items: [] } });
    },
    openBrowser: () => assert.fail("Saved sign-in must not request OAuth"),
  };
  const spotify = createSpotify(options);
  assert.equal(spotify.connected(), false);
  assert.equal(spotify.hasSession(), true);
  await assert.rejects(spotify.search("paused"), /Connect Spotify/);
  assert.equal(requests, 0);
  await spotify.resume();
  assert.equal(spotify.connected(), true);
  await spotify.search("active");
  assert.equal(requests, 2);
  spotify.pause();
  assert.equal(spotify.connected(), false);
  assert.equal(spotify.hasSession(), true);
  assert.equal(saved, "refresh-rotated");
  await assert.rejects(spotify.search("paused again"), /Connect Spotify/);
  assert.equal(requests, 2);
  await spotify.resume();
  assert.equal(requests, 2);
  spotify.close();
  const reopened = createSpotify({ ...options, savedRefreshToken: saved });
  assert.equal(reopened.connected(), false);
  assert.equal(reopened.hasSession(), true);
  await reopened.resume();
  assert.equal(requests, 3);
  assert.equal(clears, 0);
  reopened.close();
});
