const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { runInNewContext } = require("node:vm");
const { parseTrack } = require("../src/links.cjs");
const { RequestQueue } = require("../src/queue.cjs");
const { saveQueueFile, readQueueFile } = require("../src/queue-backup.cjs");
const { createRequests, requestServiceHelp } = require("../src/requests.cjs");
const { requestDefaults } = require("../src/track-policy.cjs");

const host = { source: "desktop", id: "host", name: "Host" };
const viewer = { source: "twitch", id: "42", name: "Viewer" };
const audiusLink = "https://audius.co/artist/track";
const appleLink =
  "https://music.apple.com/gb/album/some-album/123456789?i=987654321";
const audioTrack = {
  id: "kYz82",
  permalink: "/artist/track",
  title: "Track",
  user: { name: "Artist" },
  is_streamable: true,
};
const appleTrack = {
  kind: "song",
  trackId: 987654321,
  trackName: "Track",
  artistName: "Artist",
  collectionName: "Album",
  trackExplicitness: "notExplicit",
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "srp-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "queue.json");
  const limits = { total: 20, perViewer: 10, cooldownMs: 0 };
  return {
    queue: new RequestQueue(file, limits),
    file,
    limits,
    backup: join(dir, "backup.json"),
  };
}

test("recognizes individual song URLs and canonicalizes Apple album links with a selected track", () => {
  assert.equal(
    parseTrack(appleLink).url,
    "https://music.apple.com/gb/song/987654321",
  );
  assert.equal(
    parseTrack("https://itunes.apple.com/gb/song/track/987654321").url,
    parseTrack(appleLink).url,
  );
  assert.equal(parseTrack(audiusLink + "?utm_source=share").url, audiusLink);
  for (const url of [
    "https://music.apple.com/gb/album/example/123456789",
    "https://music.apple.com/gb/playlist/foo/pl.123456",
    "https://audius.co/artist/playlist/abc",
    "https://audius.co/artist/album/abc",
    "https://audius.co.evil.test/artist/track",
  ]) {
    assert.throws(() => parseTrack(url), /individual track/);
  }
});

test("Audius skips gated search results, works by URL, and survives queue restart and backup", async (t) => {
  const { queue, file, limits, backup } = await fixture(t);
  const requests = createRequests(
    queue,
    undefined,
    undefined,
    requestDefaults,
    async (url) => {
      assert.equal(url.origin, "https://api.audius.co");
      if (url.pathname === "/v1/tracks/search") {
        assert.equal(url.searchParams.get("query"), "Artist Track");
        return Response.json({
          data: [{ ...audioTrack, is_stream_gated: true }, audioTrack],
        });
      }
      assert.equal(url.pathname, "/v1/tracks");
      const path = url.searchParams.get("permalink");
      if (path === "/artist/gated")
        return Response.json({
          data: [{ ...audioTrack, permalink: path, is_stream_gated: true }],
        });
      return Response.json({
        data: [{ ...audioTrack, id: "next83", permalink: "/artist/next" }],
      });
    },
  );
  const first = await requests.add("audius: Artist Track", viewer);
  assert.equal(first.track.mediaId, "kYz82");
  assert.match(requests.confirmation(first), /from Audius/);
  const second = await requests.add("https://audius.co/artist/next", viewer);
  assert.equal(second.track.mediaId, "next83");
  await assert.rejects(
    requests.add("https://audius.co/artist/gated", viewer),
    /unavailable for public playback/,
  );
  assert.deepEqual(
    new RequestQueue(file, limits).state.pending,
    queue.state.pending,
  );
  await saveQueueFile(backup, queue.state, [file]);
  const restored = await readQueueFile(backup);
  assert.equal(restored[0].track.mediaId, first.track.mediaId);
  assert.deepEqual(restored[0].track.artists, ["Artist"]);
});

test("Apple Music matches before enqueueing and retains catalog metadata in backups", async (t) => {
  const { queue, backup, file } = await fixture(t);
  const official = {
    ...parseTrack("https://youtu.be/abcdefghijk"),
    title: "Track",
    channel: "Artist - Topic",
    explicit: false,
  };
  const second = {
    ...parseTrack("https://youtu.be/12345678901"),
    title: "Another Track",
    channel: "Artist - Topic",
    explicit: false,
  };
  const firstVersion = {
    ...parseTrack("https://youtu.be/ABCD1234567"),
    title: "Track",
    channel: "Artist - Topic",
    explicit: false,
  };
  const youtube = {
    async search(query) {
      if (query === "Artist Another Track") return [second];
      assert.equal(query, "Artist Track");
      return [firstVersion, official];
    },
    async inspect(track) {
      return track === firstVersion
        ? { ...track, embeddingBlocked: true }
        : track;
    },
  };
  const requests = createRequests(
    queue,
    youtube,
    undefined,
    { ...requestDefaults, EXPLICIT_REQUESTS: "require-flag" },
    async (url) => {
      assert.equal(url.origin, "https://itunes.apple.com");
      if (url.pathname === "/search") {
        assert.equal(url.searchParams.get("country"), "us");
        assert.equal(url.searchParams.get("term"), "Artist Track");
        return Response.json({ results: [appleTrack] });
      }
      assert.equal(url.pathname, "/lookup");
      assert.equal(url.searchParams.get("country"), "gb");
      const id = url.searchParams.get("id");
      if (id === "987654322")
        return Response.json({
          results: [
            {
              ...appleTrack,
              trackId: Number(id),
              trackExplicitness: "explicit",
            },
          ],
        });
      assert.equal(id, "987654323");
      return Response.json({
        results: [
          { ...appleTrack, trackId: Number(id), trackName: "Another Track" },
        ],
      });
    },
  );

  const entry = await requests.add("apple music: Artist Track", viewer);
  assert.equal(entry.original.explicit, false);
  assert.equal(entry.original.provider, "apple-music");
  assert.equal(entry.track.url, official.url);
  assert.match(
    requests.confirmation(entry),
    /Apple Music link converted to a YouTube alternative/,
  );
  await assert.rejects(requests.add(appleLink, host), /already in the queue/);
  await assert.rejects(
    requests.add(appleLink.replace("987654321", "987654322"), viewer),
    /Explicit/,
  );
  const direct = await requests.add(
    appleLink.replace("987654321", "987654323"),
    viewer,
  );
  assert.equal(direct.track.url, second.url);
  const [expected] = queue.state.pending;
  queue.start();
  assert.deepEqual(queue.state.current, expected);
  await saveQueueFile(backup, queue.state, [file]);
  assert.deepEqual((await readQueueFile(backup))[0].original, entry.original);
});

test("unmatched new Apple Music requests are declined and legacy entries advance to the next song", async (t) => {
  const { queue } = await fixture(t);
  const inaccurate = {
    ...parseTrack("https://youtu.be/abcdefghijk"),
    title: "Track",
    channel: "Another Artist",
  };
  const requests = createRequests(
    queue,
    {
      async search() {
        return [inaccurate];
      },
      async inspect() {
        assert.fail("an untrusted match should not be inspected");
      },
    },
    undefined,
    requestDefaults,
    async () => Response.json({ results: [appleTrack] }),
  );
  await assert.rejects(
    requests.add(appleLink, viewer),
    /No suitable YouTube version/,
  );
  assert.equal(queue.state.pending.length, 0);

  const legacy = queue.addTrack(
    { ...parseTrack(appleLink), songTitle: "Track", artists: ["Artist"] },
    viewer,
  );
  const next = queue.add("https://youtu.be/12345678901", host);
  queue.start();
  assert.equal((await requests.resolveApplePlayback(legacy.id)).skipped, true);
  assert.equal(queue.state.current.id, next.id);
});

test("a legacy Apple Music entry is replaced in place when it has a match", async (t) => {
  const { queue } = await fixture(t);
  const legacy = queue.addTrack(
    { ...parseTrack(appleLink), songTitle: "Track", artists: ["Artist"] },
    viewer,
  );
  const next = queue.add("https://youtu.be/12345678901", host);
  const official = {
    ...parseTrack("https://youtu.be/abcdefghijk"),
    title: "Track",
    channel: "Artist - Topic",
  };
  const requests = createRequests(queue, {
    search: async () => [official],
    inspect: async (track) => track,
  });
  queue.start();
  await requests.resolveApplePlayback(legacy.id);
  assert.equal(queue.state.current.id, legacy.id);
  assert.deepEqual(queue.state.current.original, legacy.track);
  assert.deepEqual(queue.state.current.track, official);
  assert.deepEqual(queue.state.pending, [next]);
});

test("request service switches apply to links, title searches and in-flight requests", async (t) => {
  const { queue } = await fixture(t);
  const options = {
    ...requestDefaults,
    REQUEST_SERVICE_YOUTUBE: "off",
    REQUEST_SERVICE_AUDIUS: "off",
  };
  const official = {
    ...parseTrack("https://youtu.be/abcdefghijk"),
    title: "Track",
    channel: "Artist - Topic",
  };
  const search = Promise.withResolvers();
  const metadata = t.mock.fn(async () =>
    Response.json({ results: [appleTrack] }),
  );
  const requests = createRequests(
    queue,
    { search: () => search.promise, inspect: async (track) => track },
    undefined,
    options,
    metadata,
  );
  await assert.rejects(
    requests.add(audiusLink, host),
    /Audius requests are disabled/,
  );
  await assert.rejects(
    requests.add("audius: Artist Track", viewer),
    /Audius requests are disabled/,
  );
  await assert.rejects(
    requests.add("Artist Track", viewer),
    /YouTube title search is disabled/,
  );
  await assert.rejects(
    requests.add(official.url, viewer),
    /YouTube requests are disabled/,
  );
  assert.equal(metadata.mock.callCount(), 0);
  const converted = requests.add(appleLink, viewer);
  search.resolve([official]);
  assert.equal((await converted).track.url, official.url);
  queue.remove(queue.state.pending[0].id);
  const waiting = requests.add("apple-music: Another Song", viewer);
  options.REQUEST_SERVICE_APPLE_MUSIC = "off";
  await assert.rejects(waiting, /Apple Music requests are disabled/);
  assert.equal(queue.state.pending.length, 0);
});

test("Twitch service help lists enabled prefixes and directs reward viewers to Channel Points", () => {
  const settings = {
    REQUEST_SERVICE_YOUTUBE: "off",
    REQUEST_SERVICE_SOUNDCLOUD: "off",
    REQUEST_SERVICE_SPOTIFY: "off",
  };
  const help = requestServiceHelp(settings, "^song", false);
  assert.match(help, /Enabled services: Audius, Apple Music/);
  assert.match(help, /audius:, apple-music: after \^song/);
  assert.doesNotMatch(help, /spotify:|soundcloud:|youtube:/);
  assert.match(
    requestServiceHelp(settings, "^song", true),
    /in the Channel Points reward/,
  );
  assert.match(
    requestServiceHelp(
      {
        ...settings,
        REQUEST_SERVICE_AUDIUS: "off",
        REQUEST_SERVICE_APPLE_MUSIC: "off",
      },
      "^song",
    ),
    /All song request services are disabled/,
  );
});

test("Audius playback uses a fixed streaming endpoint and reports native audio events", async () => {
  const source = await readFile(join(__dirname, "../src/ui/player.js"), "utf8");
  const messages = [];
  const parent = { postMessage: (message) => messages.push(message) };
  const origin = "http://127.0.0.1:12345";
  let receiver;
  let mounted;
  const audio = Object.assign(new EventTarget(), {
    currentTime: 5,
    duration: 90,
    async play() {
      this.played = true;
    },
    pause() {
      this.paused = true;
    },
  });
  const context = {
    URL,
    URLSearchParams,
    parent,
    location: { origin: "http://127.0.0.1:12346", search: "?parent=" + origin },
    document: {
      getElementById: () => ({
        replaceChildren(child) {
          mounted = child;
        },
      }),
      createElement: (name) => {
        assert.equal(name, "audio");
        return audio;
      },
    },
    window: {
      addEventListener: (_event, callback) => {
        receiver = callback;
      },
    },
  };
  runInNewContext(source, context);
  const send = (data) => receiver({ source: parent, origin, data });
  send({
    type: "load",
    track: { provider: "audius", mediaId: "kYz82" },
    volume: 65,
  });
  assert.equal(mounted, audio);
  assert.equal(
    audio.src,
    "https://api.audius.co/v1/tracks/kYz82/stream?app_name=SongRequestPlayer",
  );
  assert.equal(audio.volume, 0.65);
  assert.equal(audio.played, true);
  audio.dispatchEvent(new Event("playing"));
  audio.dispatchEvent(new Event("timeupdate"));
  send({ type: "pause" });
  assert.equal(audio.paused, true);
  audio.dispatchEvent(new Event("pause"));
  audio.dispatchEvent(new Event("ended"));
  assert.deepEqual(
    messages
      .filter((message) => message.type === "status")
      .map((message) => message.status),
    ["playing", "paused", "ended"],
  );
  assert.deepEqual(
    structuredClone(
      messages.find((message) => message.type === "telemetry").sample,
    ),
    { elapsed: 5, duration: 90 },
  );
});
