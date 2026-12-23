const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  parsePlaylist,
  createFallbackPlaylist,
} = require("../src/fallback-playlist.cjs");
const { RequestQueue } = require("../src/queue.cjs");
const { parseTrack } = require("../src/links.cjs");

const youtubePlaylist = "https://www.youtube.com/playlist?list=PLabcdefghijk";
const spotifyPlaylist =
  "https://open.spotify.com/playlist/0123456789abcdefghijkl";
const first = {
  ...parseTrack("https://youtu.be/abcdefghijk"),
  title: "Artist - First",
  channel: "Artist - Topic",
};
const second = {
  ...parseTrack("https://youtu.be/bcdefghijkl"),
  title: "Second",
};

test("playlist URLs use exact provider hosts and canonical playlist links", () => {
  assert.equal(
    parsePlaylist(youtubePlaylist + "&si=tracking").url,
    youtubePlaylist,
  );
  assert.equal(
    parsePlaylist(spotifyPlaylist + "?si=tracking").url,
    spotifyPlaylist,
  );
  assert.throws(() =>
    parsePlaylist(
      "https://www.youtube.com.example/playlist?list=PLabcdefghijk",
    ),
  );
  assert.throws(() => parsePlaylist(first.url));
});

test("fallback loading yields to a new request, then resumes in order and skips failed tracks", async () => {
  let complete;
  let idle = true;
  const started = [];
  const fallback = createFallbackPlaylist({
    youtube: {
      readPlaylist: () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    },
    idle: () => idle,
    start: (track) => started.push(track),
    publish() {},
  });
  fallback.configure(youtubePlaylist);
  const loading = fallback.fill();
  idle = false;
  complete([first, second]);
  await loading;
  assert.deepEqual(started, []);
  idle = true;
  await fallback.fill();
  await fallback.fill();
  await fallback.fill();
  assert.deepEqual(started, [first, second, first]);
  fallback.failed({ track: first });
  await fallback.fill();
  fallback.failed({ track: second });
  await fallback.fill();
  assert.equal(started.at(-1), second);
  assert.match(fallback.view().status, /no playable tracks/);
});

test("Spotify fallback uses trusted YouTube matches and preserves the Spotify link", async () => {
  const recording = {
    ...parseTrack(spotifyPlaylist.replace("/playlist/", "/track/")),
    songTitle: "First",
    artists: ["Artist"],
  };
  const started = [];
  const fallback = createFallbackPlaylist({
    spotify: {
      readPlaylist: async (_id, limit) => {
        assert.equal(limit, 500);
        return [recording];
      },
    },
    youtube: {
      search: async () => [{ ...first, channel: "Someone else" }, first],
    },
    idle: () => true,
    start: (...args) => started.push(args),
    publish() {},
  });
  fallback.configure(spotifyPlaylist);
  await fallback.fill();
  assert.deepEqual(started, [[first, recording]]);
});

test("switching fallback playlists while loading starts only the new selection", async () => {
  const pending = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  const started = [];
  const original = parsePlaylist(youtubePlaylist).id;
  const fallback = createFallbackPlaylist({
    youtube: {
      readPlaylist: (id) => (id === original ? pending.promise : [second]),
    },
    idle: () => true,
    start(track) {
      started.push(track);
      secondStarted.resolve();
    },
    publish() {},
  });
  fallback.configure(youtubePlaylist);
  const firstLoad = fallback.fill();
  fallback.configure(youtubePlaylist + "2");
  pending.resolve([first]);
  await firstLoad;
  await secondStarted.promise;
  assert.deepEqual(started, [second]);
  fallback.configure("");
  await fallback.fill();
  assert.equal(fallback.view().enabled, false);
});

test("fallback does not use queue capacity, survive restart or enter request history", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "srp-fallback-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "queue.json");
  const limits = { total: 1, perViewer: 1 };
  const queue = new RequestQueue(file, limits);
  queue.startFallback(first);
  const fallbackId = queue.state.current.id;
  const request = queue.addTrack(first, {
    source: "twitch",
    name: "Viewer",
    id: "viewer",
  });
  const restored = new RequestQueue(file, limits);
  assert.equal(restored.state.current, null);
  assert.equal(restored.state.pending[0].id, request.id);
  queue.advance(fallbackId);
  assert.equal(queue.state.current.id, request.id);
  assert.deepEqual(queue.state.recent, []);
});

test("public YouTube playlist entries can play when the listing omits duration", async () => {
  const { createYouTube } = require("../src/youtube.cjs");
  const youtube = createYouTube({
    searchClient: {
      getPlaylist: async (url) => {
        assert.equal(url, youtubePlaylist);
        return {
          videos: [
            { id: first.mediaId, title: first.title, duration: 0 },
            { id: second.mediaId, title: second.title, private: true },
          ],
        };
      },
    },
  });
  const tracks = await youtube.readPlaylist(
    parsePlaylist(youtubePlaylist).id,
    200,
  );
  assert.deepEqual(
    tracks.map((track) => track.url),
    [first.url],
  );
});

test("a temporarily failed playlist recovers when playback is retried", async () => {
  let attempts = 0;
  const started = [];
  const fallback = createFallbackPlaylist({
    youtube: {
      readPlaylist: async () => {
        if (++attempts === 1)
          throw new Error("YouTube lookup is temporarily unavailable.");
        return [first];
      },
    },
    idle: () => true,
    start: (track) => started.push(track),
    publish() {},
  });
  fallback.configure(youtubePlaylist);
  await fallback.fill();
  assert.match(fallback.view().status, /temporarily unavailable/);
  fallback.retry();
  await fallback.fill();
  assert.deepEqual(started, [first]);
  assert.equal(fallback.view().status, "");
});

test("the reported YouTube playlist uses the second reader when the first returns no entries", async () => {
  const { createYouTube } = require("../src/youtube.cjs");
  const selected = parsePlaylist(
    "https://youtube.com/playlist?list=PL0GvsLQil0MmYC96KEs_7dTNsLm1PS6JX&si=TZTLk0kzyth06Wx2",
  );
  const youtube = createYouTube({
    searchClient: { getPlaylist: async () => ({ videos: [] }) },
    createInnertube: async () => ({
      getPlaylist: async (id) => {
        assert.equal(id, "PL0GvsLQil0MmYC96KEs_7dTNsLm1PS6JX");
        return {
          items: [{ id: first.mediaId, title: first.title }],
          has_continuation: true,
          getContinuation: async () => ({
            items: [{ id: second.mediaId, title: second.title }],
          }),
        };
      },
    }),
  });
  assert.deepEqual(
    (await youtube.readPlaylist(selected.id, 200)).map((track) => track.url),
    [first.url, second.url],
  );
});
test("the secondary public YouTube reader loads up to 500 entries across continuation pages", async () => {
  const { createYouTube } = require("../src/youtube.cjs");
  const makePage = (offset) => ({
    items: Array.from({ length: 50 }, (_, index) => ({
      id: String(offset + index).padStart(11, "0"),
      title: "Song " + (offset + index + 1),
    })),
    has_continuation: true,
    getContinuation: async () => makePage(offset + 50),
  });
  const youtube = createYouTube({
    searchClient: { getPlaylist: async () => ({ videos: [] }) },
    createInnertube: async () => ({ getPlaylist: async () => makePage(0) }),
  });
  const tracks = await youtube.readPlaylist(parsePlaylist(youtubePlaylist).id);
  assert.equal(tracks.length, 500);
  assert.equal(tracks.at(-1).title, "Song 500");
});

test("playlist diagnostics identify Music Only and embedded restrictions while accepting omitted flags", async () => {
  const { createYouTube } = require("../src/youtube.cjs");
  let video = {
    id: first.mediaId,
    snippet: { title: first.title, categoryId: "22" },
    status: { embeddable: false },
  };
  const fetcher = async (url) =>
    Response.json({
      items: url.pathname.endsWith("/playlistItems")
        ? [{ snippet: { resourceId: { videoId: first.mediaId } } }]
        : [video],
    });
  const read = (options) =>
    createYouTube({ key: "test", fetcher, ...options }).readPlaylist(
      "PLabcdefghijk",
      200,
    );
  await assert.rejects(
    read({ musicOnly: true }),
    /excluded by YouTube Music Only/,
  );
  await assert.rejects(read({}), /blocked in Embedded Player mode/);
  video = { ...video, status: {} };
  assert.equal((await read({}))[0].url, first.url);
});
test("yt-dlp Audio discovers the reported playlist through yt-dlp without downloading it", async (t) => {
  const { createYouTube } = require("../src/youtube.cjs");
  const { createYouTubeAudio } = require("../src/youtube-audio.cjs");
  const id = "PL0GvsLQil0MmYC96KEs_7dTNsLm1PS6JX";
  let calls = 0;
  const limits = [];
  const audio = createYouTubeAudio(tmpdir(), {
    find: async () => "yt-dlp",
    run: async (binary, args) => {
      calls++;
      assert.equal(binary, "yt-dlp");
      assert.ok(args.includes("--flat-playlist"));
      assert.ok(args.includes("--skip-download"));
      limits.push(args[args.indexOf("--playlist-end") + 1]);
      assert.equal(args.at(-1), "https://www.youtube.com/playlist?list=" + id);
      return {
        stdout: JSON.stringify({
          entries: [
            { id: first.mediaId, title: first.title },
            { id: second.mediaId, availability: "private" },
          ],
        }),
      };
    },
  });
  t.after(audio.close);
  const youtube = createYouTube({
    key: "test",
    embed: false,
    listPlaylistWithYtDlp: audio.readPlaylist,
    fetcher: async () => assert.fail("Playlist discovery should use yt-dlp"),
  });
  assert.deepEqual(
    (await youtube.readPlaylist(id, 200)).map((track) => track.url),
    [first.url],
  );
  const started = [];
  const fallback = createFallbackPlaylist({
    youtube,
    idle: () => true,
    start: (track) => started.push(track.url),
    publish() {},
  });
  const url =
    "https://youtube.com/playlist?list=" + id + "&si=TZTLk0kzyth06Wx2";
  fallback.configure(url);
  await fallback.fill();
  assert.deepEqual(started, [first.url]);
  assert.equal((await audio.readPlaylist(url))[0].id, first.mediaId);
  assert.equal(calls, 3);
  assert.deepEqual(limits, ["200", "500", "500"]);
});
test("fallback shuffle exposes upcoming order without taking priority from a request", async () => {
  let idle = false;
  const started = [];
  const fallback = createFallbackPlaylist({
    youtube: { readPlaylist: async () => [first, second] },
    idle: () => idle,
    start: (track) => started.push(track),
    publish() {},
    random: () => 0,
  });
  fallback.configure(youtubePlaylist, true);
  await fallback.fill();
  assert.deepEqual(
    fallback.view().tracks.map((track) => track.title),
    [second.title, first.title],
  );
  assert.deepEqual(started, []);
  idle = true;
  await fallback.fill();
  assert.deepEqual(started, [second]);
  assert.equal(fallback.view().tracks[0].title, first.title);
});
