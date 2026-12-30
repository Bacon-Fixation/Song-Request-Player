const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const http = require("node:http");
const { registerHooks } = require("node:module");
const { Writable } = require("node:stream");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { runInNewContext } = require("node:vm");
const { parseTrack } = require("../src/links.cjs");
const { RequestQueue } = require("../src/queue.cjs");
const { connectTwitch, createChatConnections } = require("../src/chat.cjs");
const { runQueueCommand } = require("../src/chat-queue.cjs");
const { createYouTube } = require("../src/youtube.cjs");
const { createRequests } = require("../src/requests.cjs");
const {
  requestDefaults,
  formatQueuedTrack,
} = require("../src/track-policy.cjs");
const { createHandler } = require("../src/server.cjs");
const {
  serveOverlay,
  overlayDefaults,
  cleanTelemetry,
  createOverlayPlayback,
} = require("../src/obs-overlay.cjs");
const {
  createRequesterAvatarLookup,
  safeAvatar,
} = require("../src/requester-avatar.cjs");
const { saveQueueFile, readQueueFile } = require("../src/queue-backup.cjs");

const video = "https://youtu.be/abcdefghijk?si=discard";
const sound = "https://soundcloud.com/artist/track-name";
const spotify =
  "https://open.spotify.com/intl-en/track/1234567890123456789012?si=discard";
const viewer = { source: "twitch", id: "42", name: "viewer" };
const host = { source: "desktop", id: "host", name: "Host" };

test("chat content filters reject explicit, age-restricted, unrated and blocked-artist requests as configured", async (t) => {
  const { queue } = await fixture(t);
  const preferences = {
    ...requestDefaults,
    EXPLICIT_REQUESTS: "block",
    BLOCKED_ARTISTS: "other\n  LIVE  ",
  };
  const youtube = {
    inspect: async (track) => ({
      ...track,
      title: "Song",
      channel: "Live - Topic",
    }),
  };
  const track = {
    ...parseTrack(spotify),
    title: "Artist - Track",
    songTitle: "Track",
    artists: ["Artist"],
    album: "Record",
    explicit: true,
  };
  const spotifyClient = {
    connected: () => true,
    inspect: async () => track,
    search: async () => [track],
  };
  const requests = createRequests(queue, youtube, spotifyClient, preferences);
  await assert.rejects(requests.add(video, viewer), /artist is blocked/);
  await assert.rejects(
    requests.add(spotify, viewer),
    /Explicit or age-restricted/,
  );
  await assert.rejects(
    requests.add("Some Song", viewer, "spotify"),
    /Explicit or age-restricted/,
  );
  youtube.inspect = async (current) => ({
    ...current,
    title: "Song",
    ageRestricted: true,
  });
  await assert.rejects(
    requests.add(video, viewer),
    /Explicit or age-restricted/,
  );
  preferences.EXPLICIT_REQUESTS = "require-flag";
  await assert.rejects(requests.add(sound, viewer), /no non-explicit rating/);
  track.explicit = false;
  const accepted = await requests.add(spotify, viewer);
  assert.equal(accepted.track.title, "Artist - Track");
  assert.equal((await requests.add(video, host)).track.ageRestricted, true);
  assert.equal(queue.state.pending.length, 2);
});

test("request confirmations select title, artist and album independently", () => {
  const track = {
    ...parseTrack(spotify),
    title: "Artist - Track",
    songTitle: "Track",
    artists: ["Artist"],
    album: "Record",
  };
  assert.match(
    formatQueuedTrack(track, {
      REPLY_TITLE: "off",
      REPLY_ARTIST: "on",
      REPLY_ALBUM: "on",
    }),
    /^Queued Artist · Album: Record for Spotify\.$/,
  );
  assert.equal(formatQueuedTrack(track), "Queued Track for Spotify.");
  assert.equal(
    formatQueuedTrack(
      { ...parseTrack(video), title: "Song", channel: "Live - Topic" },
      { REPLY_TITLE: "off", REPLY_ARTIST: "on", REPLY_ALBUM: "off" },
    ),
    "Queued Live from YouTube.",
  );
  assert.equal(
    formatQueuedTrack(parseTrack(video), {
      REPLY_TITLE: "off",
      REPLY_ALBUM: "on",
    }),
    "Queued your request from YouTube.",
  );
});

test("saved queues preserve song order, requester details and replacements when loaded", async (t) => {
  const { queue, dir } = await fixture(t);
  const first = queue.add(spotify, viewer);
  queue.start();
  queue.replace(first.id, parseTrack(video));
  queue.add(sound, { source: "youtube", id: "123", name: "Listener" });
  const localUrl = pathToFileURL(join(dir, "local song.mp3")).href;
  queue.addTrack(
    { provider: "local", title: "Local song", url: localUrl },
    host,
  );

  const backup = join(dir, "set list.json");
  assert.deepEqual(await saveQueueFile(backup, queue.state, [queue.file]), {
    saved: 3,
    skippedNetwork: 0,
  });
  await assert.rejects(
    saveQueueFile(queue.file, queue.state, [queue.file]),
    /separate file/,
  );
  const saved = await readQueueFile(backup);
  assert.equal(saved[0].original.url, parseTrack(spotify).url);
  assert.deepEqual(saved[0].requester, viewer);
  assert.equal(saved[1].requester.source, "youtube");
  assert.equal(saved[2].track.url, localUrl);

  const targetFile = join(dir, "restored.json");
  const target = new RequestQueue(targetFile, {
    total: 4,
    perViewer: 1,
    cooldownMs: 0,
  });
  const existing = target.add(spotify, host);
  target.start();
  target.setRequestsOpen(false);
  assert.deepEqual(target.appendSavedEntries(saved), {
    added: 2,
    duplicates: 1,
  });
  assert.equal(target.state.current.id, existing.id);
  assert.deepEqual(
    target.state.pending.map((entry) => entry.track.url),
    [parseTrack(sound).url, localUrl],
  );
  assert.deepEqual(target.appendSavedEntries(saved), {
    added: 0,
    duplicates: 3,
  });
  assert.deepEqual(
    new RequestQueue(targetFile, target.limits).state,
    target.state,
  );

  const limited = new RequestQueue(join(dir, "limited.json"), {
    total: 2,
    perViewer: 1,
    cooldownMs: 0,
  });
  assert.throws(
    () => limited.appendSavedEntries(saved),
    /exceed the queue limit/,
  );
  assert.equal(limited.state.pending.length, 0);
  const invalid = JSON.parse(await readFile(backup, "utf8"));
  invalid.entries[2].track.url = "file://other-computer/share/song.mp3";
  await writeFile(backup, JSON.stringify(invalid));
  await assert.rejects(
    readQueueFile(backup),
    /valid Song Request Player queue file/,
  );
});

test("queue backup protects the live queue when its directory has another path", async (t) => {
  const { queue, dir } = await fixture(t);
  queue.add(video, host);
  const fs = require("node:fs/promises");
  const before = await readFile(queue.file);
  const alternate = join(dir, "directory-alias");
  const realpath = fs.realpath;
  t.mock.method(fs, "realpath", (path) =>
    realpath(path === alternate ? dir : path),
  );

  const aliasFile = join(alternate, "queue.json");
  await assert.rejects(
    saveQueueFile(aliasFile, queue.state, [aliasFile]),
    /separate file/,
  );
  await assert.rejects(
    saveQueueFile(queue.file, queue.state, [aliasFile]),
    /separate file/,
  );
  const canonicalTemporary = join(dir, "queue.json.tmp");
  await assert.rejects(
    saveQueueFile(canonicalTemporary, queue.state, [
      join(alternate, "queue.json.tmp"),
    ]),
    /separate file/,
  );
  await assert.rejects(readFile(canonicalTemporary), { code: "ENOENT" });
  assert.deepEqual(await readFile(queue.file), before);
});

test("recovers startup with an empty queue and preserves both malformed JSON and invalid entries", async (t) => {
  const { file, limits } = await fixture(t);
  for (const content of [
    '{"pending":',
    '{"pending":[null],"current":null,"volume":65}',
  ]) {
    await writeFile(file, content);
    const recovered = new RequestQueue(file, limits);
    assert.equal(await readFile(recovered.recoveredFile, "utf8"), content);
    assert.deepEqual(recovered.state.pending, []);
    assert.equal(recovered.state.current, null);
    recovered.add(video, viewer);
    assert.equal(new RequestQueue(file, limits).state.pending.length, 1);
  }
});

test("queue export reports network tracks skipped and saves remaining songs", async (t) => {
  const { queue, dir } = await fixture(t);
  queue.addTrack(
    {
      provider: "local",
      title: "Shared song",
      url: "file://example.test/music/song.mp3",
    },
    host,
  );
  const backup = join(dir, "network-audio.json");
  await assert.rejects(
    saveQueueFile(backup, queue.state, []),
    /only contains network-share audio/,
  );
  await assert.rejects(readFile(backup), { code: "ENOENT" });
  queue.add(video, viewer);
  assert.deepEqual(await saveQueueFile(backup, queue.state, []), {
    saved: 1,
    skippedNetwork: 1,
  });
  assert.equal(
    (await readQueueFile(backup))[0].track.url,
    parseTrack(video).url,
  );
});

test("downloaded track titles persist and a stale title cannot update the next song", async (t) => {
  const { queue } = await fixture(t);
  const requested = queue.add(video, viewer);
  queue.add(sound, host);
  queue.start();
  queue.updateCurrentTitle(requested, "Actual song title");
  assert.equal(queue.state.current.id, requested.id);
  assert.equal(queue.state.current.track.url, requested.track.url);
  assert.equal(
    new RequestQueue(queue.file, queue.limits).state.current.track.title,
    "Actual song title",
  );
  const titled = queue.state.current;
  queue.advance(requested.id);
  queue.updateCurrentTitle(titled, "Late title");
  assert.equal(queue.state.current.track.title, parseTrack(sound).title);
});

async function fixture(t, limits = { total: 8, perViewer: 3, cooldownMs: 0 }) {
  const dir = await mkdtemp(join(tmpdir(), "song-requests-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "queue.json");
  return { dir, file, limits, queue: new RequestQueue(file, limits) };
}

test("normalizes supported URLs and refuses other targets", () => {
  assert.deepEqual(parseTrack(`<${video}>`), {
    provider: "youtube",
    title: "YouTube · abcdefghijk",
    url: "https://www.youtube.com/watch?v=abcdefghijk",
    mediaId: "abcdefghijk",
  });
  assert.equal(
    parseTrack(spotify).url,
    "https://open.spotify.com/track/1234567890123456789012",
  );
  assert.equal(parseTrack(sound + "?utm_source=test").title, "track name");
  for (const input of [
    "https://youtube.com.evil.test/watch?v=abcdefghijk",
    "https://youtube.com@localhost/watch?v=abcdefghijk",
    "https://youtu.be:18888/abcdefghijk",
    "http://youtu.be/abcdefghijk",
    "https://youtube.com/playlist?list=abcd",
    "https://soundcloud.com/artist/sets/a",
    "https://soundcloud.com/artist/tracks",
    "https://open.spotify.com/album/1234567890123456789012",
  ])
    assert.throws(() => parseTrack(input), Error);
});

test("persists queue, source matches and volume; ignores repeated completion", async (t) => {
  const { file, limits, queue } = await fixture(t);
  const requested = queue.add(spotify, viewer);
  const next = queue.add(video, host);
  assert.throws(
    () => queue.add("https://www.youtube.com/watch?v=abcdefghijk", host),
    /already/,
  );
  queue.start();
  assert.throws(
    () => queue.replace(requested.id, parseTrack(spotify)),
    /playable/,
  );
  assert.throws(
    () => queue.replace(requested.id, parseTrack(video)),
    /already/,
  );
  queue.replace(requested.id, parseTrack(sound));
  queue.volume(42);
  assert.equal(queue.state.normalizeVolume, true);
  queue.normalizeVolume(false);
  const restored = new RequestQueue(file, limits);
  assert.deepEqual(restored.state.current.requester, viewer);
  assert.equal(restored.state.current.original.provider, "spotify");
  assert.equal(restored.state.current.track.provider, "soundcloud");
  assert.equal(restored.state.volume, 42);
  assert.equal(restored.state.normalizeVolume, false);
  restored.advance(requested.id);
  restored.advance(requested.id);
  assert.equal(restored.state.current.id, next.id);
  restored.advance(next.id);
  assert.equal(restored.state.current, null);
});

test("Twitch staff and VIP track limits count active tracks and retain queue-wide limits", async (t) => {
  const { queue } = await fixture(t, {
    total: 6,
    perViewer: 1,
    cooldownMs: 0,
    twitch: { owner: 0, moderator: 2, vip: "" },
  });
  const moderator = { ...viewer, role: "moderator" };
  const vip = { ...viewer, id: "43", role: "vip" };
  const broadcaster = { ...viewer, id: "44", role: "owner" };
  const track = (number) =>
    "https://youtu.be/" + String(number).padStart(11, "0");
  const current = queue.add(track(1), moderator);
  queue.start();
  queue.add(track(2), moderator);
  assert.equal(queue.state.current.id, current.id);
  assert.throws(() => queue.add(track(3), moderator), /per-viewer/);
  assert.equal(queue.state.current.requester.role, undefined);
  queue.add(track(3), vip);
  assert.throws(() => queue.add(track(4), vip), /per-viewer/);
  queue.add(track(4), broadcaster);
  queue.add(track(5), broadcaster);
  assert.throws(() => queue.add(track(5), broadcaster), /already in the queue/);
  queue.add(track(6), broadcaster);
  assert.throws(() => queue.add(track(7), broadcaster), /queue is full/);
  queue.setRequestsOpen(false);
  assert.throws(() => queue.add(track(8), broadcaster), /requests are closed/);
});

test("enforces limits and lets the host reorder and remove requests", async (t) => {
  const { queue } = await fixture(t, {
    total: 3,
    perViewer: 1,
    cooldownMs: 1500,
  });
  const first = queue.add(video, viewer, 100);
  assert.throws(() => queue.add(sound, viewer, 101), /Wait/);
  assert.throws(() => queue.add(sound, viewer, 1600), /per-viewer/);
  const other = queue.add(sound, { ...viewer, source: "discord" }, 101);
  queue.add(spotify, host);
  assert.throws(() => queue.add("https://youtu.be/12345678901", host), /full/);
  queue.moveUp(other.id);
  queue.remove(first.id);
  queue.start();
  assert.equal(queue.state.current.id, other.id);
  assert.equal(queue.state.pending.length, 1);
});

test("checks chat queue ownership, moves waiting tracks and preserves request intake and recent tracks", async (t) => {
  const { queue, file, limits } = await fixture(t);
  const discordViewer = { ...viewer, source: "discord" };
  const command = (action, position) =>
    runQueueCommand(queue, viewer, "viewer", action, position);
  const mod = (action, position) =>
    runQueueCommand(queue, viewer, "moderator", action, position);
  const initial = queue.add(video, viewer);
  const next = queue.add(spotify, discordViewer);
  queue.add(sound, viewer);
  queue.start();
  assert.match(command("mine"), /current track.*#2/);
  assert.match(command("list", 2), /^#2 track name/);
  assert.match(command("remove", 1), /only remove your own/);
  assert.match(command("close"), /requires a chat moderator/);
  assert.match(command("remove"), /Removed track name/);
  const desktop = queue.add(sound, host);
  assert.match(mod("bump", 0), /positive queue position/);
  mod("bump", 2);
  assert.deepEqual(
    queue.state.pending.map((entry) => entry.id),
    [desktop.id, next.id],
  );
  mod("close");
  assert.equal(new RequestQueue(file, limits).state.requestsOpen, false);
  await assert.rejects(
    createRequests(queue).add("A title", discordViewer),
    /requests are closed/,
  );
  queue.add("https://soundcloud.com/artist/another", host);
  mod("skip");
  assert.equal(queue.state.current.id, desktop.id);
  queue.advance(initial.id);
  const restored = new RequestQueue(file, limits);
  assert.deepEqual(restored.state.recent, [initial.track.title]);
  assert.match(command("recent"), /YouTube/);
  mod("open");
  assert.equal(queue.state.requestsOpen, true);
});

test("queue replies number waiting songs and removal honors separate owner and moderator permissions", async (t) => {
  const { queue } = await fixture(t);
  queue.add(video, host);
  queue.start();
  queue.add(spotify, host);
  const preferences = {
    REPLY_QUEUE_POSITION: "on",
    REPLY_TITLE: "on",
    QUEUE_REMOVE_OWN: "off",
    QUEUE_REMOVE_ANY: "owners",
    QUEUE_MANAGE: "off",
  };
  const requests = createRequests(queue, undefined, undefined, preferences);
  const entry = await requests.add(sound, viewer);
  assert.equal(
    requests.confirmation(entry),
    "Queued #2: track name from SoundCloud.",
  );
  const run = (role, action, position) =>
    runQueueCommand(queue, viewer, role, action, position, preferences);
  assert.match(run("viewer", "remove", 2), /permission/);
  assert.match(run("moderator", "remove", 1), /permission/);
  assert.match(run("owner", "remove"), /Specify a queue position/);
  assert.match(run("owner", "skip"), /restricted/);
  assert.match(run("owner", "remove", 1), /Removed/);
  assert.equal(
    requests.confirmation(entry),
    "Queued #2: track name from SoundCloud.",
  );
  assert.match(run("owner", "remove", 1), /Removed/);
  assert.equal(queue.state.pending.length, 0);
  assert.equal(queue.state.current.track.url, parseTrack(video).url);
});

test("a request retains its accepted position after autoplay promotes it", async (t) => {
  const { queue } = await fixture(t);
  const settings = { ...requestDefaults };
  const requests = createRequests(queue, undefined, undefined, settings);
  queue.onChange = (_previous, added) => {
    if (added) queue.start();
  };
  const entry = await requests.add(sound, viewer);
  assert.equal(queue.state.current.id, entry.id);
  assert.deepEqual(queue.state.pending, []);
  assert.equal(
    requests.confirmation(entry),
    "Queued #1: track name from SoundCloud.",
  );
  settings.REPLY_QUEUE_POSITION = "off";
  assert.equal(
    requests.confirmation(entry),
    "Queued track name from SoundCloud.",
  );
});

test("skip permission can override the other queue management actions", async (t) => {
  const { queue } = await fixture(t);
  queue.add(video, host);
  queue.start();
  const next = queue.add(sound, host);
  const settings = { QUEUE_MANAGE: "off", QUEUE_SKIP: "owners" };
  const run = (role, action) =>
    runQueueCommand(queue, viewer, role, action, undefined, settings);
  assert.match(run("moderator", "skip"), /restricted/);
  assert.match(run("owner", "close"), /restricted/);
  assert.doesNotMatch(run("moderator", "help"), /skip/);
  assert.match(run("owner", "help"), /skip/);
  assert.match(run("owner", "skip"), /^Skipped/);
  assert.equal(queue.state.current.id, next.id);
});

test("Spotify requests find playable YouTube alternatives and keep their original link", async (t) => {
  const { queue } = await fixture(t);
  const expected = {
    ...parseTrack(spotify),
    songTitle: "The Track",
    title: "The Artist - The Track",
    artists: ["The Artist"],
  };
  const source = {
    connected: () => true,
    inspect: t.mock.fn(async () => expected),
  };
  const result = {
    ...parseTrack(video),
    title: "The Artist - The Track (Official Audio)",
  };
  const youtube = {
    search: t.mock.fn(async () => [result]),
    inspect: async () => result,
  };
  const requests = createRequests(queue, youtube, source);
  const entry = await requests.add(spotify, viewer);
  queue.start();
  assert.deepEqual(await requests.alternatives(entry.id), {
    query: "The Artist The Track",
    results: [result],
  });
  assert.deepEqual(youtube.search.mock.calls[0].arguments, [
    "The Artist The Track",
  ]);
  assert.equal(source.inspect.mock.callCount(), 1);
  await requests.replace(entry.id, result.url);
  assert.deepEqual(queue.state.current, {
    ...entry,
    track: result,
    original: expected,
  });
});

test("Spotify matching can resolve an older queued link using its public title", async (t) => {
  const { queue } = await fixture(t);
  const entry = queue.add(spotify, host);
  queue.start();
  const lookup = async (url) => {
    assert.equal(url.origin + url.pathname, "https://open.spotify.com/oembed");
    assert.equal(url.searchParams.get("url"), entry.track.url);
    return Response.json({ title: "Public Song Title" });
  };
  const youtube = {
    search: async (query) => {
      assert.equal(query, "Public Song Title");
      return [parseTrack(video)];
    },
  };
  const requests = createRequests(
    queue,
    youtube,
    undefined,
    requestDefaults,
    lookup,
  );
  assert.equal(
    (await requests.alternatives(entry.id)).query,
    "Public Song Title",
  );
  const unavailable = createRequests(
    queue,
    youtube,
    undefined,
    requestDefaults,
    async () => Response.error(),
  );
  assert.deepEqual(await unavailable.alternatives(entry.id), {
    query: "",
    results: [],
  });
});

test("a converted Spotify URL is queued as YouTube and the confirmation can hide its original service", async (t) => {
  const { queue } = await fixture(t);
  const original = {
    ...parseTrack(spotify),
    songTitle: "Song",
    artists: ["Artist"],
    title: "Artist - Song",
  };
  const match = {
    ...parseTrack(video),
    title: "Song",
    channel: "Artist - Topic",
  };
  const youtube = { search: async () => [match], inspect: async () => match };
  const service = { connected: () => true, inspect: async () => original };
  const options = { ...requestDefaults, SPOTIFY_YOUTUBE_AUTO: "on" };
  const requests = createRequests(queue, youtube, service, options);
  const entry = await requests.add(spotify, viewer);
  assert.equal(entry.track, match);
  assert.equal(entry.original, original);
  assert.equal(
    requests.confirmation(entry),
    "Queued #1: Song. Spotify link converted to a YouTube alternative.",
  );
  options.REPLY_ORIGINAL_SERVICE = "off";
  assert.equal(
    requests.confirmation(entry),
    "Queued #1: Song. Converted to a YouTube alternative.",
  );
  const long = formatQueuedTrack(match, options, 1, {
    ...original,
    songTitle: "A".repeat(230),
  });
  assert.ok(long.length <= 140);
  assert.match(long, /Converted to a YouTube alternative\.$/);
  await assert.rejects(requests.add(video, host), /already in the queue/);
  await assert.rejects(requests.add(spotify, host), /already in the queue/);
});

test("Spotify searches use the public embed artist when signed out", async (t) => {
  const { queue } = await fixture(t);
  const entry = queue.add(spotify, host);
  queue.start();
  const fetcher = async (url) => {
    if (url.pathname === "/oembed")
      return Response.json({ title: "You & Me - Radio Edit" });
    assert.match(url.pathname, /^\/embed\/track\//);
    return new Response(
      "<title>You &amp; Me - Radio Edit - The Artist &amp; Band | Spotify</title>",
    );
  };
  const youtube = { search: t.mock.fn(async () => []) };
  const requests = createRequests(
    queue,
    youtube,
    undefined,
    requestDefaults,
    fetcher,
  );
  assert.deepEqual(await requests.alternatives(entry.id), {
    query: "The Artist & Band You & Me - Radio Edit",
    results: [],
  });
  assert.equal(youtube.search.mock.callCount(), 1);
});

test("Spotify auto-pick prefers the matching artist recording, honors policy, and keeps the request", async (t) => {
  const { queue } = await fixture(t);
  const original = {
    ...parseTrack(spotify),
    songTitle: "The Song",
    title: "The Artist - The Song",
    artists: ["The Artist"],
    explicit: false,
  };
  const entry = queue.addTrack(original, viewer);
  queue.start();
  const live = {
    ...parseTrack("https://youtu.be/12345678901"),
    title: "The Artist - The Song (Live)",
    channel: "The Artist",
  };
  const cover = {
    ...parseTrack("https://youtu.be/12345678902"),
    title: "The Artist - The Song",
    channel: "Covers",
  };
  const exact = {
    ...parseTrack(video),
    title: "The Artist - The Song (Official Audio)",
    channel: "The Artist - Topic",
  };
  let inspected = { ...exact, ageRestricted: true };
  const youtube = {
    search: async () => [live, cover, exact],
    inspect: t.mock.fn(async () => inspected),
  };
  const settings = {
    ...requestDefaults,
    SPOTIFY_YOUTUBE_AUTO: "off",
    EXPLICIT_REQUESTS: "block",
  };
  const requests = createRequests(queue, youtube, undefined, settings);
  assert.deepEqual((await requests.alternatives(entry.id, "", true)).results, [
    exact,
    cover,
    live,
  ]);
  assert.equal(youtube.inspect.mock.callCount(), 0);
  settings.SPOTIFY_YOUTUBE_AUTO = "on";
  assert.equal(
    (await requests.alternatives(entry.id, "", true)).applied,
    undefined,
  );
  assert.equal(queue.state.current, entry);
  inspected = exact;
  assert.equal((await requests.alternatives(entry.id, "", true)).applied, true);
  assert.deepEqual(queue.state.current, { ...entry, track: exact, original });
});

test("a Spotify recording stays manual when the actual artist only offers a live version", async (t) => {
  const { queue } = await fixture(t);
  const entry = queue.addTrack(
    { ...parseTrack(spotify), songTitle: "Song", artists: ["Artist"] },
    viewer,
  );
  queue.start();
  const live = {
    ...parseTrack(video),
    title: "Song (Live)",
    channel: "Artist",
  };
  const youtube = { search: async () => [live], inspect: t.mock.fn() };
  const requests = createRequests(queue, youtube, undefined, {
    ...requestDefaults,
    SPOTIFY_YOUTUBE_AUTO: "on",
  });
  assert.deepEqual(await requests.alternatives(entry.id, "", true), {
    query: "Artist Song",
    results: [live],
  });
  assert.equal(youtube.inspect.mock.callCount(), 0);
  assert.equal(queue.state.current, entry);
});

test("overlay holds the outgoing track until the successor starts, the queue empties, or a timeout expires", async (t) => {
  const { queue } = await fixture(t);
  let now = 0;
  const playback = createOverlayPlayback(() => now);
  queue.onChange = (previous) =>
    playback.queueChanged(queue.state.current, previous.current);
  const first = queue.add(video, host);
  const next = queue.add(sound, host);
  queue.start();
  playback.start(first);
  playback.sample(first, { elapsed: 20, duration: 100 });
  const last = queue.add(spotify, host);
  assert.equal(playback.get().entry, first);
  assert.equal(playback.get().telemetry.elapsed, 20);
  assert.equal(playback.get().transitioning, undefined);
  playback.stop(first);
  queue.advance(first.id);
  now += 2000;
  assert.equal(playback.get().entry, first);
  assert.equal(playback.get().transitioning, true);
  assert.equal(playback.get().telemetry.elapsed, 20);
  playback.start(next);
  assert.equal(playback.get().entry, next);
  assert.deepEqual(playback.get().telemetry, {});
  playback.stop(next);
  now += 500;
  assert.equal(playback.get(), undefined);
  playback.start(next);
  queue.advance(next.id);
  now += 8001;
  assert.equal(playback.get(), undefined);
  playback.start(last);
  queue.advance(last.id);
  assert.equal(playback.get(), undefined);
});

test("rechecks chat request intake after an asynchronous title lookup", async (t) => {
  const { queue } = await fixture(t);
  let finish;
  const requests = createRequests(queue, {
    search: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const pending = requests.add("A title", viewer);
  queue.setRequestsOpen(false);
  finish([parseTrack(video)]);
  await assert.rejects(pending, /requests are closed/);
  assert.deepEqual(queue.state.pending, []);
});

test("replaces a blocked video without losing its requester or advancing the queue", async (t) => {
  const { file, limits, queue } = await fixture(t);
  const requested = queue.add(video, viewer);
  const next = queue.add(sound, host);
  queue.start();
  assert.throws(
    () => queue.replace(next.id, parseTrack(video)),
    /no longer active/,
  );
  assert.throws(
    () => queue.replace(requested.id, parseTrack(video)),
    /different/,
  );
  assert.throws(
    () => queue.replace(requested.id, parseTrack(sound)),
    /already/,
  );
  queue.replace(requested.id, parseTrack("https://youtu.be/12345678901"));
  queue.replace(
    requested.id,
    parseTrack("https://soundcloud.com/artist/alternate"),
  );
  const restored = new RequestQueue(file, limits);
  assert.equal(restored.state.current.id, requested.id);
  assert.deepEqual(restored.state.current.requester, viewer);
  assert.deepEqual(restored.state.current.original, requested.track);
  assert.equal(restored.state.current.track.title, "alternate");
  assert.equal(restored.state.pending[0].id, next.id);
  restored.advance(requested.id);
  assert.equal(restored.state.current.id, next.id);
});

test("plays YouTube URLs through the video element and forwards playback events and errors", async () => {
  const script = await readFile(join(__dirname, "../src/ui/player.js"), "utf8");
  const origin = "http://127.0.0.1:12345";
  const messages = [];
  const parent = { postMessage: (message) => messages.push(message) };
  let receive;
  let autoplayBlocked;
  let mounted;
  const element = Object.assign(new EventTarget(), {
    api: {
      addEventListener(name, callback) {
        assert.equal(name, "onAutoplayBlocked");
        autoplayBlocked = callback;
      },
    },
    playCalls: 0,
    pauseCalls: 0,
    async play() {
      this.playCalls++;
    },
    async pause() {
      this.pauseCalls++;
    },
  });
  const context = {
    URL,
    URLSearchParams,
    parent,
    location: { origin: "http://127.0.0.1:12346", search: `?parent=${origin}` },
    document: {
      getElementById: () => ({
        replaceChildren(child) {
          mounted = child;
        },
      }),
      createElement: (name) => {
        assert.equal(name, "youtube-video");
        return element;
      },
    },
    window: {
      addEventListener: (_event, callback) => {
        receive = callback;
      },
    },
  };
  runInNewContext(script, context);
  const send = (data) => receive({ source: parent, origin, data });
  const track = parseTrack(video);
  send({ type: "load", track, volume: 65 });
  assert.equal(mounted, element);
  assert.equal(element.src, track.url);
  assert.equal(element.config.origin, context.location.origin);
  assert.equal(element.controls, true);
  assert.equal(element.playsInline, true);
  assert.equal(element.volume, 0.65);
  send({ type: "volume", value: 30 });
  assert.equal(element.volume, 0.3);
  assert.equal(element.playCalls, 0);
  element.currentTime = 7;
  element.duration = 143;
  element.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(element.playCalls, 1);
  assert.deepEqual(
    structuredClone(
      messages.find((message) => message.type === "telemetry").sample,
    ),
    { elapsed: 7, duration: 143 },
  );
  send({ type: "pause" });
  send({ type: "play" });
  assert.equal(element.pauseCalls, 1);
  assert.equal(element.playCalls, 2);
  for (const event of ["playing", "pause", "ended"])
    element.dispatchEvent(new Event(event));
  for (const code of [101, 150, 153]) {
    element.error = { code };
    element.dispatchEvent(new Event("error"));
  }
  autoplayBlocked();
  assert.deepEqual(
    messages
      .filter((message) => message.type === "status")
      .map((message) => message.status),
    [
      "playing",
      "paused",
      "ended",
      "embedding-blocked",
      "embedding-blocked",
      "error",
      "error",
    ],
  );
  assert.match(messages.at(-2).message, /153/);
  assert.match(messages.at(-1).message, /blocked autoplay/);
});

test("checks direct links, ranks eligible title matches, and offers unqueued alternatives", async (t) => {
  const original = "abcdefghijk";
  const first = "12345678901";
  const second = "12345678902";
  const regional = "12345678903";
  const live = "12345678904";
  const restricted = "12345678905";
  function resource(
    id,
    title,
    embeddable,
    contentDetails = {},
    liveBroadcastContent = "none",
  ) {
    return {
      id,
      snippet: { title, liveBroadcastContent },
      status: { embeddable, privacyStatus: "public" },
      contentDetails,
    };
  }
  const items = new Map([
    [original, resource(original, "Artist: Song", false)],
    [first, resource(first, "Artist: Song (First Version)", true)],
    [second, resource(second, "Artist: Song (Second Version)", true)],
    [
      regional,
      resource(regional, "Region Locked", true, {
        regionRestriction: { allowed: ["GB"] },
      }),
    ],
    [live, resource(live, "Live", true, {}, "live")],
    [
      restricted,
      resource(restricted, "Age Restricted", true, {
        contentRating: { ytRating: "ytAgeRestricted" },
      }),
    ],
  ]);
  let searches = 0;
  const youtube = createYouTube({
    key: "example",
    fetcher: async (url, options) => {
      assert.equal(url.origin, "https://www.googleapis.com");
      assert.equal(options.headers["X-Goog-Api-Key"], "example");
      assert.equal(url.searchParams.has("key"), false);
      if (url.pathname.endsWith("/search")) {
        searches++;
        assert.equal(url.searchParams.get("videoEmbeddable"), "true");
        assert.equal(url.searchParams.get("videoSyndicated"), "true");
        assert.equal(url.searchParams.get("regionCode"), "US");
        return {
          ok: true,
          json: async () => ({
            items: [original, regional, live, restricted, first, second].map(
              (videoId) => ({ id: { videoId } }),
            ),
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          items: url.searchParams
            .get("id")
            .split(",")
            .map((id) => items.get(id))
            .filter(Boolean)
            .reverse(),
        }),
      };
    },
  });
  const { queue } = await fixture(t);
  const requests = createRequests(queue, youtube);
  const blocked = await requests.add(video, viewer);
  assert.equal(blocked.track.embeddingBlocked, true);
  assert.equal(blocked.track.title, "Artist: Song");
  const titleRequest = await requests.add("Artist:   Song", host);
  assert.equal(titleRequest.track.mediaId, first);
  assert.equal(titleRequest.track.title, "Artist: Song (First Version)");
  queue.start();
  const alternatives = await requests.alternatives(blocked.id);
  assert.equal(searches, 1);
  assert.equal(alternatives.query, "Artist: Song");
  assert.deepEqual(
    alternatives.results.map((track) => track.mediaId),
    [second],
  );
  await assert.rejects(
    () => requests.replace(blocked.id, `https://youtu.be/${regional}`),
    /cannot be embedded/,
  );
  await requests.replace(blocked.id, alternatives.results[0].url);
  assert.deepEqual(queue.state.current.requester, viewer);
  assert.equal(queue.state.current.original.mediaId, original);
  assert.equal(queue.state.current.track.mediaId, second);
});

test("uses youtube-sr for keyless song titles and alternatives for a direct link", async (t) => {
  const { queue } = await fixture(t);
  const original = "abcdefghijk";
  const first = "12345678901";
  const second = "12345678902";
  const result = (id, title) => ({
    id,
    title,
    duration: 180_000,
    channel: { name: "Artist" },
  });
  const getVideo = t.mock.fn(async (url) => {
    const id = new URL(url).searchParams.get("v");
    return result(
      id,
      id === original ? "Artist Song" : "Artist Song (Alternative)",
    );
  });
  const search = t.mock.fn(async (query, options) => {
    assert.equal(query, "Artist Song");
    const { requestOptions, ...filters } = options;
    assert.deepEqual(filters, { type: "video", limit: 10, safeSearch: true });
    assert.ok(requestOptions.signal instanceof AbortSignal);
    return [
      result("invalid", "Bad ID"),
      { ...result("12345678903", "Livestream"), live: true },
      result(first, "Artist Song (First Version)"),
      result(first, "Duplicate"),
      result(original, "Artist Song"),
      result(second, "Artist Song (Alternative)"),
    ];
  });
  const requests = createRequests(
    queue,
    createYouTube({ searchClient: { search, getVideo } }),
  );
  const direct = await requests.add(video, viewer);
  assert.equal(direct.track.mediaId, original);
  assert.equal(getVideo.mock.callCount(), 1);
  assert.equal(direct.track.title, "Artist Song");
  assert.equal(
    (await requests.add("Artist   Song", host)).track.mediaId,
    first,
  );
  queue.start();
  const alternatives = await requests.alternatives(direct.id);
  assert.equal(alternatives.query, "Artist Song");
  assert.deepEqual(
    alternatives.results.map((track) => [track.mediaId, track.channel]),
    [[second, "Artist"]],
  );
  assert.equal(search.mock.callCount(), 1);
  await requests.replace(direct.id, alternatives.results[0].url);
  assert.equal(queue.state.current.track.title, "Artist Song (Alternative)");
  assert.deepEqual(queue.state.current.requester, viewer);
});

test("pasted YouTube watch links use embed metadata when the keyless lookup fails", async (t) => {
  const { queue } = await fixture(t);
  const url =
    "https://www.youtube.com/watch?v=J-3OCbo5sK4&list=example&index=28";
  const fetcher = t.mock.fn(async (endpoint) => {
    assert.equal(
      endpoint.origin + endpoint.pathname,
      "https://www.youtube.com/oembed",
    );
    assert.equal(
      endpoint.searchParams.get("url"),
      "https://www.youtube.com/watch?v=J-3OCbo5sK4",
    );
    return {
      ok: true,
      json: async () => ({
        title: "Selling The Drama",
        author_name: "Live - Topic",
      }),
    };
  });
  const youtube = createYouTube({
    fetcher,
    searchClient: {
      getVideo: async () => {
        throw new Error("No title");
      },
    },
  });
  const entry = await createRequests(queue, youtube).add(url, viewer);
  assert.equal(entry.track.title, "Selling The Drama");
  assert.equal(entry.track.channel, "Live - Topic");
  assert.equal(fetcher.mock.callCount(), 1);
});

test("falls back to YouTube.js when youtube-sr returns no usable results or the API is unavailable", async (t) => {
  const { queue } = await fixture(t);
  const fallback = t.mock.fn(async (query, filters) => {
    assert.match(query, /^Artist Song/);
    assert.deepEqual(filters, { type: "video" });
    return {
      videos: [
        {
          video_id: "12345678901",
          title: "Upcoming",
          is_upcoming: true,
          duration: { seconds: 180 },
        },
        {
          content_id: "12345678902",
          metadata: { title: { toString: () => "Artist Song" } },
          duration: { seconds: 180 },
        },
        {
          video_id: "12345678902",
          title: "Duplicate",
          duration: { seconds: 180 },
        },
      ],
    };
  });
  const createInnertube = t.mock.fn(async (options) => {
    assert.equal(options.enable_safety_mode, true);
    assert.equal(options.retrieve_player, false);
    return { search: fallback };
  });
  const keyless = createYouTube({
    searchClient: { search: async () => [] },
    createInnertube,
  });
  const queued = await createRequests(queue, keyless).add("Artist Song", host);
  assert.equal(queued.track.mediaId, "12345678902");
  assert.equal(queued.track.title, "Artist Song");
  await keyless.search("Artist Song Official");
  assert.equal(createInnertube.mock.callCount(), 1);
  const keyed = createYouTube({
    key: "example",
    fetcher: async () => ({ ok: false, status: 403 }),
    searchClient: {
      search: async () => {
        throw new Error("Search response changed");
      },
    },
    createInnertube,
  });
  assert.deepEqual(
    (await keyed.search("Artist Song")).map((track) => track.mediaId),
    ["12345678902"],
  );
  assert.equal(fallback.mock.callCount(), 3);
});

test("keeps direct links usable when YouTube lookup fails", async (t) => {
  const { queue } = await fixture(t);
  const unavailableClient = async () => {
    throw new Error("Simulated search failure");
  };
  const failedProviders = {
    searchClient: { search: unavailableClient },
    createInnertube: unavailableClient,
  };
  const keyless = createRequests(queue, createYouTube(failedProviders));
  await assert.rejects(
    () => keyless.add("Sample Song", host),
    /temporarily unavailable/,
  );
  assert.equal((await keyless.add(sound, viewer)).track.provider, "soundcloud");
  let calls = 0;
  const unavailable = createRequests(
    queue,
    createYouTube({
      ...failedProviders,
      key: "example",
      fetcher: async () => {
        calls++;
        return { ok: false, status: 403 };
      },
    }),
  );
  await assert.rejects(
    () => unavailable.add("https://example.com/song", host),
    /individual/,
  );
  assert.equal(calls, 0);
  assert.equal(
    (await unavailable.add(video, viewer)).track.embeddingBlocked,
    undefined,
  );
  await assert.rejects(() => unavailable.add("Sample Song", host), /quota/);
});

test(
  "uses Twitch EventSub commands and Helix replies with local queue permissions",
  { timeout: 3000 },
  async (t) => {
    const { queue } = await fixture(t);
    const replies = [];
    const type = "channel.chat.message";
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url === "https://id.twitch.tv/oauth2/validate") {
        assert.equal(options.headers.Authorization, "OAuth testtoken");
        return Response.json({
          login: "requestbot",
          user_id: "1",
          client_id: "client",
          scopes: ["user:read:chat", "user:write:chat"],
        });
      }
      if (url instanceof URL) {
        assert.equal(url.pathname, "/helix/users");
        if (url.searchParams.has("id")) {
          assert.equal(url.searchParams.get("id"), "1");
          return Response.json({
            data: [{ id: "1", display_name: "RequestBot" }],
          });
        }
        assert.equal(url.searchParams.get("login"), "caster");
        return Response.json({ data: [{ id: "123", display_name: "Caster" }] });
      }
      if (url.endsWith("/subscriptions")) {
        assert.deepEqual(JSON.parse(options.body), {
          type,
          version: "1",
          condition: { broadcaster_user_id: "123", user_id: "1" },
          transport: { method: "websocket", session_id: "session" },
        });
      } else {
        assert.equal(url, "https://api.twitch.tv/helix/chat/messages");
        replies.push(JSON.parse(options.body));
        return Response.json({ data: [{ is_sent: true }] });
      }
      return new Response(null, { status: 202 });
    });
    class FakeSocket extends EventTarget {
      receive(message_type, payload) {
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              metadata: { message_type, subscription_type: type },
              payload,
            }),
          }),
        );
      }
      close() {
        this.dispatchEvent(new Event("close"));
      }
    }
    const socket = new FakeSocket();
    t.mock.method(globalThis, "WebSocket", function (url) {
      assert.equal(url, "wss://eventsub.wss.twitch.tv/ws");
      return socket;
    });
    const statuses = [];
    let identity;
    const delayed = Promise.withResolvers();
    const searchStarted = Promise.withResolvers();
    const requests = createRequests(queue, {
      inspect: async (track) => ({ ...track, title: "Test Track" }),
      search: () => {
        searchStarted.resolve();
        return delayed.promise;
      },
    });
    const stop = connectTwitch(
      {
        TWITCH_CHANNEL: "caster",
        TWITCH_OAUTH_TOKEN: "testtoken",
        TWITCH_REQUEST_COMMAND: "^song",
        TWITCH_QUEUE_COMMAND: "^queue",
        CHAT_SHORTCUT_SKIP: "!next",
        CHAT_SHORTCUT_REMOVE: "^withdraw",
        TWITCH_REWARDS_ENABLED: "off",
      },
      queue,
      (value, account) => {
        statuses.push(value);
        identity = account;
      },
      requests,
    );
    t.after(stop);
    await new Promise(setImmediate);
    socket.receive("session_welcome", { session: { id: "session" } });
    await new Promise(setImmediate);
    assert.equal(statuses.at(-1), "Connected");
    assert.deepEqual(identity, { displayName: "RequestBot" });
    let sequence = 0;
    async function chat(text, fields = {}) {
      socket.receive("notification", {
        event: {
          message_id: "message-" + ++sequence,
          broadcaster_user_id: "123",
          chatter_user_id: "42",
          chatter_user_login: "viewer",
          chatter_user_name: "Viewer",
          message: { text },
          ...fields,
        },
      });
      await new Promise(setImmediate);
    }
    const mod = { chatter_user_id: "43", badges: [{ set_id: "moderator" }] };
    const owner = { chatter_user_id: "123" };
    await chat("^song " + video, { broadcaster_user_id: "456" });
    await chat("^song " + video);
    assert.equal(queue.state.pending.length, 1);
    assert.deepEqual(queue.state.pending[0].requester, {
      ...viewer,
      name: "Viewer",
    });
    assert.deepEqual(replies[0], {
      broadcaster_id: "123",
      sender_id: "1",
      message: "@viewer Queued #1: Test Track from YouTube.",
      reply_parent_message_id: "message-2",
    });
    await chat("!songqueue close", owner);
    await chat("^queue close", { ...mod, source_broadcaster_user_id: "456" });
    assert.equal(queue.state.requestsOpen, true);
    await chat("^QUEUE close", mod);
    assert.equal(queue.state.requestsOpen, false);
    await chat("^queue open", owner);
    await chat("^withdraw");
    assert.deepEqual(queue.state.pending, []);
    queue.add(video, host);
    queue.start();
    const next = queue.add(sound, host);
    await chat("!next", { ...mod, source_broadcaster_user_id: "456" });
    assert.equal(queue.state.current.track.url, parseTrack(video).url);
    await chat("!NEXT", mod);
    assert.equal(queue.state.current.id, next.id);
    await chat("^queue skip", owner);
    assert.equal(queue.state.current, null);
    await chat("^song delayed song");
    await searchStarted.promise;
    stop();
    delayed.resolve([parseTrack(video)]);
    await new Promise(setImmediate);
    assert.deepEqual(queue.state.pending, []);
  },
);

test("Twitch serves request and queue service help with rewards on and live toggles", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) =>
    url.includes("/validate")
      ? Response.json({
          login: "caster",
          user_id: "100",
          client_id: "client",
          scopes: ["user:read:chat", "user:write:chat"],
        })
      : new Response(null, { status: 202 }),
  );
  const socket = new EventTarget();
  socket.close = () => {};
  t.mock.method(globalThis, "WebSocket", function () {
    return socket;
  });
  const settings = {
    TWITCH_CHANNEL: "caster",
    TWITCH_OAUTH_TOKEN: "testtoken",
    TWITCH_REWARDS_ENABLED: "on",
    TWITCH_REQUEST_COMMAND: "^song",
    TWITCH_QUEUE_COMMAND: "^queue",
    REQUEST_SERVICE_AUDIUS: "off",
  };
  const replies = [];
  const stop = connectTwitch(
    settings,
    {},
    () => {},
    {
      add() {
        assert.fail("Help must not submit a request");
      },
    },
    settings,
    undefined,
    async (_auth, _signal, text) => {
      replies.push(text);
    },
  );
  t.after(stop);
  await new Promise(setImmediate);
  function send(message_type, payload) {
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          metadata: { message_type, subscription_type: "channel.chat.message" },
          payload,
        }),
      }),
    );
  }
  send("session_welcome", { session: { id: "session" } });
  await new Promise(setImmediate);
  function chat(text, message_id) {
    send("notification", {
      event: {
        broadcaster_user_id: "100",
        chatter_user_id: "42",
        message_id,
        message: { text },
      },
    });
  }
  chat("^song help", "1");
  await new Promise(setImmediate);
  assert.match(replies[0], /in the Channel Points reward/);
  assert.doesNotMatch(replies[0], /audius:/);
  settings.REQUEST_SERVICE_AUDIUS = "on";
  chat("^queue services", "2");
  await new Promise(setImmediate);
  assert.match(replies[1], /audius:/);
});

test("Twitch reports invalid credentials without opening EventSub", async (t) => {
  const env = { TWITCH_CHANNEL: "caster", TWITCH_OAUTH_TOKEN: "testtoken" };
  const account = {
    login: "requestbot",
    user_id: "1",
    client_id: "client",
    scopes: ["user:read:chat", "user:write:chat"],
  };
  const cases = [
    [{ status: 401 }, /invalid or expired/],
    [
      { ok: true, json: async () => ({ ...account, user_id: null }) },
      /User Access Token/,
    ],
    [
      { ok: true, json: async () => ({ ...account, login: null }) },
      /User Access Token/,
    ],
    [
      { ok: true, json: async () => ({ ...account, scopes: ["chat:read"] }) },
      /user:read:chat and user:write:chat/,
    ],
  ];
  const socket = t.mock.method(globalThis, "WebSocket");
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [result, expected] of cases) {
    response = result;
    const statuses = [];
    const stop = connectTwitch(env, {}, (value) => statuses.push(value), {});
    await new Promise(setImmediate);
    stop();
    assert.match(statuses.at(-1), expected);
  }
  assert.equal(socket.mock.callCount(), 0);
});

test(
  "starts, updates and retries each chat connection independently",
  { timeout: 3000 },
  async (t) => {
    t.mock.method(globalThis, "fetch", async (url) =>
      typeof url === "string"
        ? Response.json({
            login: "bot",
            user_id: "1",
            client_id: "client",
            scopes: ["user:read:chat", "user:write:chat"],
          })
        : Response.json({ data: [{ id: "123" }] }),
    );
    const { queue } = await fixture(t);
    const sockets = [];
    const clients = [];
    class FakeSocket extends EventTarget {
      send() {}
      close() {
        this.closed = true;
        this.dispatchEvent(new Event("close"));
      }
    }
    t.mock.method(globalThis, "WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const discordEvents = {
      ClientReady: "ready",
      Error: "error",
      ShardError: "shardError",
      ShardReconnecting: "shardReconnecting",
      ShardResume: "shardResume",
      InteractionCreate: "interactionCreate",
      VoiceStateUpdate: "voiceStateUpdate",
    };
    const guildCommands = [
      {
        id: "other-command",
        name: "ping",
        description: "Another command",
        type: 1,
      },
    ];
    class FakeDiscord extends EventEmitter {
      application = { id: "app" };
      user = { displayName: "Song Bot" };
      guilds = {
        cache: new Map([
          [
            "123456789012345678",
            {
              name: "Bacon's Lounge",
              voiceStates: { cache: new Map() },
              members: { me: { displayName: "Lounge DJ" } },
              channels: {
                cache: new Map(),
                fetch: async (id) => ({
                  id,
                  guildId: "123456789012345678",
                  name: id === "234567890123456789" ? "song-requests" : "music",
                  type: id === "456789012345678901" ? 2 : 0,
                  joinable: true,
                  speakable: true,
                }),
              },
            },
          ],
        ]),
      };
      constructor() {
        super();
        this.guilds.fetch = async (id) => this.guilds.cache.get(id);
        clients.push(this);
      }
      commands = [];
      rest = {
        get: async () => [...guildCommands],
        post: async (_route, { body }) => {
          this.commands.push(body.name);
          const existing = guildCommands.find(
            (command) => command.name === body.name,
          );
          if (existing) Object.assign(existing, body);
          else guildCommands.push({ ...body, type: 1, id: body.name });
        },
        patch: async (route, { body }) => {
          const existing = guildCommands.find(
            (command) => route === "/commands/" + command.id,
          );
          assert.ok(existing);
          assert.equal(
            guildCommands.some(
              (command) => command !== existing && command.name === body.name,
            ),
            false,
          );
          Object.assign(existing, body);
        },
      };
      isReady() {
        return !this.destroyed;
      }
      async login(token) {
        if (token === "rejected-token")
          throw Object.assign(new Error("Rejected"), { code: "TokenInvalid" });
        this.emit(discordEvents.ClientReady);
      }
      async destroy() {
        this.destroyed = true;
      }
    }
    const stubUrl = pathToFileURL(
      join(__dirname, "song-request-test-discord.cjs"),
    ).href;
    globalThis.songRequestTestDiscord = {
      Client: FakeDiscord,
      Events: discordEvents,
      GatewayIntentBits: { Guilds: 1, GuildVoiceStates: 128 },
      ChannelType: { GuildVoice: 2 },
      Routes: {
        applicationGuildCommands: () => "/commands",
        applicationGuildCommand: (_app, _guild, id) => "/commands/" + id,
      },
      ApplicationCommandType: { ChatInput: 1 },
      ApplicationCommandOptionType: { String: 3, Integer: 4 },
      MessageFlags: { Ephemeral: 64 },
      PermissionFlagsBits: { ManageMessages: 8192n },
    };
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "discord.js")
          return { url: stubUrl, shortCircuit: true };
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url === stubUrl)
          return {
            format: "commonjs",
            source: "module.exports = globalThis.songRequestTestDiscord",
            shortCircuit: true,
          };
        return next(url, context);
      },
    });
    t.after(() => {
      hooks.deregister();
      delete globalThis.songRequestTestDiscord;
    });
    const status = {};
    const identities = {};
    const add = t.mock.fn(async () => ({
      track: { provider: "youtube", title: "Test Song" },
    }));
    const memberChanges = [];
    const chat = createChatConnections(
      queue,
      { add },
      (name, value, identity) => {
        status[name] = value;
        identities[name] = identity;
      },
      undefined,
      undefined,
      (id) => memberChanges.push(id),
    );
    t.after(chat.close);
    const active = {
      TWITCH_CHANNEL: "channel",
      TWITCH_OAUTH_TOKEN: "",
      DISCORD_GUILD_ID: "123456789012345678",
      DISCORD_BOT_TOKEN: "working-token",
      DISCORD_CHANNEL_ID: "234567890123456789",
    };
    chat.apply(null, active);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    assert.deepEqual(status, {
      twitch: "OAuth token needed",
      discord: "Connected",
      youtube: "Disabled",
      twitchRewards: "Disabled",
    });
    assert.deepEqual(clients[0].commands, ["songrequest", "songqueue"]);
    assert.equal(
      (await chat.voiceChannel(active.DISCORD_GUILD_ID, "456789012345678901"))
        .name,
      "music",
    );
    const guild = clients[0].guilds.cache.get(active.DISCORD_GUILD_ID);
    const hostId = "123456789012345679";
    const voiceId = "456789012345678901";
    assert.equal(
      chat.memberInVoiceChannel(active.DISCORD_GUILD_ID, voiceId, hostId),
      false,
    );
    guild.voiceStates.cache.set(hostId, { channelId: voiceId });
    clients[0].emit(
      discordEvents.VoiceStateUpdate,
      { channelId: null },
      {
        id: hostId,
        guild: { id: active.DISCORD_GUILD_ID },
        channelId: voiceId,
      },
    );
    assert.equal(
      chat.memberInVoiceChannel(active.DISCORD_GUILD_ID, voiceId, hostId),
      true,
    );
    guild.voiceStates.cache.delete(hostId);
    clients[0].emit(
      discordEvents.VoiceStateUpdate,
      { channelId: voiceId },
      { id: hostId, guild: { id: active.DISCORD_GUILD_ID }, channelId: null },
    );
    assert.equal(
      chat.memberInVoiceChannel(active.DISCORD_GUILD_ID, voiceId, hostId),
      false,
    );
    assert.deepEqual(memberChanges, [hostId, hostId]);
    await assert.rejects(
      chat.voiceChannel(active.DISCORD_GUILD_ID, active.DISCORD_CHANNEL_ID),
      /Choose a voice channel/,
    );
    assert.deepEqual(identities.discord, {
      displayName: "Lounge DJ",
      guildName: "Bacon's Lounge",
      channelName: "song-requests",
      channelRestricted: true,
    });
    clients[0].emit(discordEvents.ShardReconnecting);
    assert.equal(identities.discord, undefined);
    clients[0].emit(discordEvents.ShardResume);
    await settle();
    assert.equal(identities.discord.channelName, "song-requests");
    const service = guildCommands
      .find((command) => command.name === "songrequest")
      .options.find((option) => option.name === "service");
    assert.deepEqual(
      service.choices.map((choice) => choice.value),
      ["youtube", "soundcloud", "spotify", "audius", "apple-music"],
    );
    const queueFromDiscord = (channelId, hasPermission, action = "close") =>
      new Promise((resolve) => {
        clients.at(-1).emit(discordEvents.InteractionCreate, {
          isChatInputCommand: () => true,
          guildId: active.DISCORD_GUILD_ID,
          channelId,
          commandName: active.DISCORD_QUEUE_COMMAND || "songqueue",
          user: { id: "42", username: "viewer" },
          options: { getString: () => action, getInteger: () => null },
          memberPermissions: { has: (flag) => flag === 8192n && hasPermission },
          reply: resolve,
        });
      });
    assert.match(
      (await queueFromDiscord("345678901234567890", true)).content,
      /configured song request channel/,
    );
    assert.match(
      (await queueFromDiscord(active.DISCORD_CHANNEL_ID, false)).content,
      /requires a chat moderator/,
    );
    assert.equal(queue.state.requestsOpen, true);
    const closed = await queueFromDiscord(active.DISCORD_CHANNEL_ID, true);
    assert.match(closed.content, /are closed/);
    assert.equal(closed.flags, 64);
    assert.equal(queue.state.requestsOpen, false);
    const current = queue.add(video, host);
    queue.start();
    assert.match(
      (await queueFromDiscord(active.DISCORD_CHANNEL_ID, false, "skip"))
        .content,
      /requires a chat moderator/,
    );
    assert.equal(queue.state.current.id, current.id);
    assert.match(
      (await queueFromDiscord(active.DISCORD_CHANNEL_ID, true, "skip")).content,
      /^Skipped/,
    );
    assert.equal(queue.state.current, null);

    chat.apply(active, { ...active, TWITCH_OAUTH_TOKEN: "oauth:testtoken" });
    await settle();
    assert.equal(active.TWITCH_OAUTH_TOKEN, "oauth:testtoken");
    assert.equal(status.twitch, "Connecting to Twitch chat");
    chat.apply(active, { ...active, YOUTUBE_PLAYBACK: "embed" });
    assert.equal(clients.length, 1);
    assert.equal(clients[0].destroyed, undefined);

    chat.apply(active, { ...active, DISCORD_BOT_TOKEN: "rejected-token" });
    await settle();
    assert.equal(clients[0].destroyed, true);
    assert.equal(status.discord, "Bot token rejected");
    clients[0].emit(discordEvents.ShardError);
    assert.equal(status.discord, "Bot token rejected");

    chat.apply(active, { ...active }, "discord");
    await settle();
    assert.equal(clients.length, 3);
    assert.equal(sockets.length, 1);
    assert.equal(status.discord, "Bot token rejected");

    chat.apply(active, { ...active, DISCORD_BOT_TOKEN: "working-token" });
    await settle();
    assert.equal(status.discord, "Connected");

    chat.apply(active, { ...active }, "twitch");
    await settle();
    assert.equal(sockets.length, 2);
    assert.equal(sockets[0].closed, true);
    chat.apply(active, { ...active, TWITCH_OAUTH_TOKEN: "" });
    assert.equal(sockets[1].closed, true);
    assert.equal(status.twitch, "OAuth token needed");
    assert.equal(clients.length, 4);
    assert.equal(status.discord, "Connected");

    chat.apply(active, { ...active, DISCORD_QUEUE_COMMAND: "musicqueue" });
    await settle();
    assert.equal(clients.length, 5);
    assert.equal(status.discord, "Connected");
    assert.deepEqual(
      guildCommands.map(({ id, name }) => [id, name]),
      [
        ["other-command", "ping"],
        ["songrequest", "songrequest"],
        ["songqueue", "musicqueue"],
      ],
    );
    queue.setRequestsOpen(true);
    assert.match(
      (await queueFromDiscord(active.DISCORD_CHANNEL_ID, true)).content,
      /are closed/,
    );

    chat.apply(active, { ...active, DISCORD_QUEUE_COMMAND: "ping" });
    await settle();
    assert.match(status.discord, /conflicts with an existing command/);
    assert.equal(
      guildCommands.find((command) => command.id === "other-command")
        .description,
      "Another command",
    );

    chat.apply(active, { ...active, DISCORD_QUEUE_COMMAND: "songqueue" });
    await settle();
    assert.equal(status.discord, "Connected");
    assert.equal(
      guildCommands.find((command) => command.id === "songqueue").name,
      "songqueue",
    );

    const requestRegistration = guildCommands.find(
      (command) => command.id === "songrequest",
    );
    chat.apply(active, { ...active, DISCORD_REQUEST_COMMAND: "sr" });
    await settle();
    assert.equal(status.discord, "Connected");
    assert.equal(requestRegistration.name, "sr");
    assert.equal(
      guildCommands.some((command) => command.name === "songrequest"),
      false,
    );
    const interaction = {
      isChatInputCommand: () => true,
      guildId: active.DISCORD_GUILD_ID,
      channelId: active.DISCORD_CHANNEL_ID,
      user: { id: "42", username: "viewer", globalName: "Global Viewer" },
      member: {
        nick: "Server Viewer",
        displayAvatarURL: () =>
          "https://cdn.discordapp.com/avatars/42/avatar.png",
      },
      options: {
        getString: (key) => ({ query: "Test Song", service: "youtube" })[key],
      },
      deferReply: async () => {},
    };
    const reply = await new Promise((resolve) =>
      clients.at(-1).emit(discordEvents.InteractionCreate, {
        ...interaction,
        commandName: "sr",
        editReply: resolve,
      }),
    );
    assert.match(reply.content, /Queued Test Song/);
    assert.deepEqual(add.mock.calls[0].arguments.slice(0, 3), [
      "Test Song",
      {
        source: "discord",
        id: "42",
        name: "Server Viewer",
        avatar: "https://cdn.discordapp.com/avatars/42/avatar.png",
      },
      "youtube",
    ]);

    const unconverted = queue.add(spotify, host);
    const notices = [];
    add.mock.mockImplementationOnce(async () => unconverted);
    await new Promise((resolve) =>
      clients.at(-1).emit(discordEvents.InteractionCreate, {
        ...interaction,
        commandName: "sr",
        editReply: resolve,
        followUp: async (message) => {
          notices.push(message);
        },
      }),
    );
    queue.start();
    queue.replace(unconverted.id, parseTrack(video));
    chat.queueChanged(unconverted);
    chat.queueChanged(unconverted);
    await settle();
    assert.deepEqual(notices, [
      {
        content: "Spotify link converted to a YouTube alternative.",
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ]);
    queue.advance(unconverted.id);

    chat.apply(active, { ...active, DISCORD_REQUEST_COMMAND: "songrequest" });
    await settle();
    assert.equal(status.discord, "Connected");
    assert.equal(requestRegistration.name, "songrequest");

    chat.apply(active, {
      ...active,
      DISCORD_REQUEST_COMMAND: "songqueue",
      DISCORD_QUEUE_COMMAND: "songrequest",
    });
    await settle();
    assert.equal(status.discord, "Connected");
    assert.deepEqual(
      guildCommands.map(({ id, name }) => [id, name]),
      [
        ["other-command", "ping"],
        ["songrequest", "songqueue"],
        ["songqueue", "songrequest"],
      ],
    );

    const searchStarted = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    queue.setRequestsOpen(true);
    add.mock.mockImplementationOnce(
      createRequests(queue, {
        search: () => {
          searchStarted.resolve();
          return delayed.promise;
        },
      }).add,
    );
    let replied = false;
    clients.at(-1).emit(discordEvents.InteractionCreate, {
      ...interaction,
      commandName: "songqueue",
      editReply: () => {
        replied = true;
      },
    });
    await searchStarted.promise;
    chat.apply(active, { ...active, DISCORD_CHANNEL_ID: "345678901234567890" });
    delayed.resolve([parseTrack(video)]);
    await settle();
    assert.deepEqual(queue.state.pending, []);
    assert.equal(replied, false);
    assert.equal(identities.discord.channelName, "music");
    chat.apply(active, { ...active, DISCORD_CHANNEL_ID: "" });
    await settle();
    assert.equal(identities.discord.channelRestricted, false);
    assert.equal(identities.discord.channelName, undefined);

    const disconnectedClient = clients.at(-1);
    chat.apply(active, {
      ...active,
      DISCORD_CONNECTION_ENABLED: "off",
      TWITCH_CONNECTION_ENABLED: "off",
    });
    await settle();
    assert.equal(disconnectedClient.destroyed, true);
    assert.equal(status.discord, "Disconnected (settings saved)");
    assert.equal(status.twitch, "Disconnected (settings saved)");
    assert.equal(status.twitchRewards, "Disconnected (settings saved)");
    assert.equal(active.DISCORD_BOT_TOKEN, "working-token");
    const clientsBefore = clients.length;
    chat.apply(active, { ...active, QUEUE_LIMIT: 12 });
    await settle();
    assert.equal(clients.length, clientsBefore);
    chat.apply(active, { ...active, DISCORD_CONNECTION_ENABLED: "on" });
    await settle();
    assert.equal(status.discord, "Connected");
    assert.equal(clients.length, clientsBefore + 1);
    assert.equal(status.twitch, "Disconnected (settings saved)");
    chat.apply(active, {
      ...active,
      TWITCH_CONNECTION_ENABLED: "on",
      TWITCH_OAUTH_TOKEN: "oauth:testtoken",
    });
    await settle();
    assert.equal(status.twitch, "Connecting to Twitch chat");
    assert.equal(status.twitchRewards, "Disabled");
    const activeSocket = sockets.at(-1);
    chat.apply(active, { ...active, TWITCH_CONNECTION_ENABLED: "off" });
    assert.equal(activeSocket.closed, true);
    assert.equal(active.TWITCH_OAUTH_TOKEN, "oauth:testtoken");
  },
);

function mockHttpRequest(handle, hostName) {
  return async (url, headers = {}) => {
    const chunks = [];
    const response = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    response.headers = {};
    response.setHeader = (name, value) => {
      response.headers[name] = value;
    };
    response.writeHead = (status, values) => {
      response.status = status;
      Object.assign(response.headers, values);
      return response;
    };
    const done = once(response, "finish");
    await handle(
      { url, method: "GET", headers: { host: hostName, ...headers } },
      response,
    );
    await done;
    return { ...response, body: Buffer.concat(chunks).toString() };
  };
}

test("loopback HTTP serves listed assets and authorized local audio ranges", async (t) => {
  const { dir } = await fixture(t);
  const file = join(dir, "track.wav");
  await writeFile(file, "0123456789");
  const hostName = "127.0.0.1:12345";
  const handle = createHandler(
    "/private/",
    () => hostName,
    { "index.html": "index.html" },
    () => "default-src 'none'",
    (id) => (id === "test-id" ? file : null),
  );
  const request = mockHttpRequest(handle, hostName);
  const page = await request("/private/index.html");
  assert.equal(page.status, 200);
  assert.equal(page.headers["Content-Security-Policy"], "default-src 'none'");
  assert.match(page.body, /Song Request Player/);
  assert.equal((await request("/index.html")).status, 404);
  assert.equal(
    (await request("/private/index.html", { host: "elsewhere.test" })).status,
    404,
  );
  assert.equal((await request("/private/audio/unknown")).status, 404);
  const audio = await request("/private/audio/test-id", { range: "bytes=3-6" });
  assert.equal(audio.status, 206);
  assert.equal(audio.headers["Content-Range"], "bytes 3-6/10");
  assert.equal(audio.headers["Content-Type"], "audio/wav");
  assert.equal(audio.body, "3456");
  assert.equal(
    (await request("/private/audio/test-id", { range: "bytes=10-" })).status,
    416,
  );
});

test("loopback rejects unrelated requests and contains errors from a not-yet-ready policy", async () => {
  const host = "127.0.0.1:12345";
  let policyCalls = 0;
  const request = mockHttpRequest(createHandler("/private/", () => host, {}, () => {
    policyCalls++;
    throw new Error("Provider initializing");
  }, () => null), host);
  assert.equal((await request("/unrelated")).status, 404);
  assert.equal(policyCalls, 0);
  assert.equal((await request("/private/index.html")).status, 404);
  assert.equal(policyCalls, 1);
});

test("OBS browser source exposes only the playing title and requester on loopback", async (t) => {
  let handle;
  const createServer = http.createServer;
  t.mock.method(http, "createServer", (listener) => {
    handle = listener;
    return createServer(listener);
  });
  let playing;
  const appearance = {
    ...overlayDefaults,
    OBS_METER: "on",
    OBS_ACCENT: "#004488",
  };
  const overlay = await serveOverlay(
    () => playing,
    () => appearance,
    0,
  );
  t.after(overlay.close);
  const url = new URL(overlay.url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/obs/now-playing.html");
  const request = mockHttpRequest(handle, url.host);
  const page = await request(url.pathname);
  assert.match(page.body, /Now Playing Overlay/);
  assert.match(page.headers["Content-Security-Policy"], /connect-src 'self'/);
  for (const name of ["now-playing.css", "now-playing.js"]) {
    const asset = await request(new URL(name, url).pathname);
    assert.equal(asset.status, 200);
  }
  const statePath = new URL("now-playing.json", url).pathname;
  const idle = await request(statePath);
  assert.equal(idle.headers["Cache-Control"], "no-store");
  assert.equal(JSON.parse(idle.body), null);
  playing = {
    entry: { id: "yt", track: parseTrack(video), requester: viewer },
    telemetry: { elapsed: 4, duration: 150, level: 0 },
  };
  const youtube = JSON.parse((await request(statePath)).body);
  assert.equal(youtube.title, "YouTube video");
  assert.equal(youtube.requester, "viewer");
  assert.equal(
    youtube.artwork,
    "https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg",
  );
  assert.equal(youtube.appearance.accent, "#004488");
  assert.equal(youtube.elapsed, 4);
  assert.equal(youtube.duration, 150);
  assert.equal(youtube.progress, 4 / 150);
  assert.equal(youtube.appearance.progressDot, true);
  assert.equal(youtube.level, 0);
  appearance.OBS_ARTWORK = "off";
  appearance.OBS_ELAPSED = "off";
  appearance.OBS_DURATION = "off";
  appearance.OBS_METER = "off";
  const hidden = JSON.parse((await request(statePath)).body);
  assert.deepEqual(
    [hidden.artwork, hidden.elapsed, hidden.duration, hidden.level],
    [null, null, null, null],
  );
  assert.equal(hidden.progress, 4 / 150);
  appearance.OBS_PROGRESS = "off";
  assert.equal(JSON.parse((await request(statePath)).body).progress, null);
  playing = {
    entry: { id: "sc", track: parseTrack(sound), requester: viewer },
    telemetry: {
      elapsed: 5,
      duration: 90,
      trackWaveform: { mode: "track-waveform", values: [5, 9] },
    },
  };
  appearance.OBS_VISUALIZATION = "waveform";
  assert.equal(
    JSON.parse((await request(statePath)).body).visualization.mode,
    "track-waveform",
  );
  appearance.OBS_VISUALIZATION = "spectrum";
  assert.equal(JSON.parse((await request(statePath)).body).visualization, null);
  playing = {
    entry: {
      id: "local",
      track: { title: "Song <Live>", url: "file:///local/track.mp3" },
      requester: viewer,
    },
  };
  assert.equal(
    JSON.parse((await request(statePath)).body).title,
    "Song <Live>",
  );
  assert.doesNotMatch((await request(statePath)).body, /file:/);
  playing = undefined;
  assert.equal(JSON.parse((await request(statePath)).body), null);
  assert.equal(
    (await request(new URL("index.html", url).pathname)).status,
    404,
  );
});

test("Twitch overlay avatar lookups reuse the client ID and cache profile results", async (t) => {
  const avatar = "https://static-cdn.jtvnw.net/jtv_user_pictures/profile.png";
  const fetcher = t.mock.fn(async (url, { headers }) => {
    const endpoint = new URL(url);
    if (endpoint.host === "id.twitch.tv") {
      assert.equal(headers.Authorization, "OAuth token");
      return { ok: true, json: async () => ({ client_id: "testid" }) };
    }
    assert.equal(endpoint.href, "https://api.twitch.tv/helix/users?id=42");
    assert.equal(headers["Client-Id"], "testid");
    return {
      ok: true,
      json: async () => ({ data: [{ id: "42", profile_image_url: avatar }] }),
    };
  });
  const lookup = createRequesterAvatarLookup(() => "oauth:token", fetcher);
  assert.equal(lookup(viewer), null);
  assert.equal(lookup(viewer), null);
  await new Promise(setImmediate);
  assert.equal(lookup(viewer), avatar);
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(safeAvatar("youtube", "https://example.test/avatar.png"), null);
  assert.equal(
    safeAvatar("discord", "http://cdn.discordapp.com/avatars/42/avatar.png"),
    null,
  );
});

test("overlay accepts known artwork hosts and finite media measurements", () => {
  const artwork = "https://i1.sndcdn.com/artworks-example.jpg";
  assert.deepEqual(
    cleanTelemetry({ elapsed: 5, duration: 90, artwork }, "soundcloud"),
    { elapsed: 5, duration: 90, artwork },
  );
  assert.deepEqual(
    cleanTelemetry(
      {
        elapsed: -1,
        duration: Infinity,
        level: 2,
        artwork: "https://example.test/art.png",
      },
      "soundcloud",
    ),
    {},
  );
  assert.deepEqual(cleanTelemetry({ level: 0.5, artwork }, "local"), {
    level: 0.5,
  });
});

test("YouTube Music Only verifies links, search results, and queue imports", async (t) => {
  const music = parseTrack(video);
  const other = parseTrack("https://youtu.be/12345678901");
  const unknown = parseTrack("https://youtu.be/12345678902");
  const details = [
    {
      id: music.mediaId,
      snippet: {
        title: "Song",
        categoryId: "10",
        liveBroadcastContent: "none",
      },
      status: { embeddable: true },
    },
    {
      id: other.mediaId,
      snippet: {
        title: "Talk",
        categoryId: "22",
        liveBroadcastContent: "none",
      },
      status: { embeddable: true },
    },
  ];
  const fetcher = t.mock.fn(async (url) => {
    if (url.pathname.endsWith("/search")) {
      assert.equal(url.searchParams.get("videoCategoryId"), "10");
      return Response.json({
        items: details.map(({ id }) => ({ id: { videoId: id } })),
      });
    }
    assert.match(url.searchParams.get("fields"), /categoryId/);
    const ids = url.searchParams.get("id").split(",");
    return Response.json({
      items: details.filter(({ id }) => ids.includes(id)),
    });
  });
  const youtube = createYouTube({ key: "key", musicOnly: true, fetcher });
  assert.equal((await youtube.inspect(music)).title, "Song");
  await assert.rejects(youtube.inspect(other), /outside the Music category/);
  await assert.rejects(youtube.inspect(unknown), /Could not verify/);
  assert.deepEqual(
    (await youtube.search("Song")).map((track) => track.mediaId),
    [music.mediaId],
  );
  await youtube.checkImportedTracks([
    { track: music },
    { track: parseTrack(sound) },
  ]);
  await assert.rejects(
    youtube.checkImportedTracks([{ track: music }, { track: other }]),
    /outside the Music category/,
  );
  const keyless = createYouTube({
    musicOnly: true,
    fetcher: async () => assert.fail("unexpected lookup"),
  });
  await assert.rejects(
    keyless.search("Song"),
    /requires a YouTube Data API key/,
  );
  await assert.rejects(
    keyless.inspect(music),
    /requires a YouTube Data API key/,
  );
  const failed = createYouTube({
    key: "key",
    musicOnly: true,
    fetcher: async () => new Response(null, { status: 403 }),
    searchClient: {
      search: () =>
        assert.fail("strict search must not fall back to unverified results"),
    },
  });
  await assert.rejects(failed.search("Song"), /quota/);
});

test("SoundCloud published waveforms use approved metadata with one fetch per track", async (t) => {
  const url = "https://wave.sndcdn.com/example_m.json";
  const png = "https://wis.sndcdn.com/example_m.png";
  const fetcher = t.mock.fn(async (endpoint, options) => {
    assert.equal(endpoint, url);
    assert.equal(options.redirect, "error");
    return Response.json({ height: 50, samples: [0, 25, 50] });
  });
  const overlay = createOverlayPlayback(Date.now, fetcher);
  const entry = { track: parseTrack(sound) };
  overlay.start(entry);
  overlay.sample(entry, { waveformUrl: "https://evil.test/wave.json" });
  overlay.sample(entry, {
    waveformUrl: "https://wave.sndcdn.com/redirect.json?target=private",
  });
  assert.equal(fetcher.mock.callCount(), 0);
  overlay.sample(entry, { elapsed: 5, duration: 90, waveformUrl: url });
  overlay.sample(entry, { elapsed: 6, waveformUrl: url });
  await new Promise(setImmediate);
  assert.equal(fetcher.mock.callCount(), 1);
  assert.deepEqual(overlay.get().telemetry, {
    elapsed: 6,
    duration: 90,
    waveformImage: undefined,
    trackWaveform: { mode: "track-waveform", values: [0, 128, 255] },
  });
  overlay.sample(entry, { waveformUrl: png });
  assert.equal(overlay.get().telemetry.waveformImage, png);
  assert.equal(overlay.get().telemetry.trackWaveform, undefined);
  assert.equal(overlay.get().telemetry.level, undefined);
});
test("the Song Queue overlay serves the ordered requests with its own appearance settings", async (t) => {
  let handle;
  const createServer = http.createServer;
  t.mock.method(http, "createServer", (listener) => {
    handle = listener;
    return createServer(listener);
  });
  let requests = [
    {
      id: "a",
      track: { provider: "youtube", mediaId: "abcdefghijk", title: "First" },
      requester: { source: "desktop", name: "Viewer" },
    },
  ];
  const settings = {
    ...overlayDefaults,
    OBS_ARTWORK: "off",
    OBS_ACCENT: "#ffffff",
    OBS_REQUESTER_NAME: "on",
    OBS_QUEUE_ARTWORK: "on",
    OBS_QUEUE_ACCENT: "#005599",
    OBS_QUEUE_REQUESTER_NAME: "off",
  };
  const overlay = await serveOverlay(
    () => null,
    () => settings,
    0,
    () => requests,
  );
  t.after(overlay.close);
  const url = new URL("song-queue.json", overlay.queueUrl);
  const request = mockHttpRequest(handle, url.host);
  const page = await request(new URL(overlay.queueUrl).pathname);
  assert.equal(page.status, 200);
  assert.match(page.body, /Song Queue/);
  const data = JSON.parse((await request(url.pathname)).body);
  assert.equal(data.appearance.accent, "#005599");
  assert.equal(data.entries[0].title, "First");
  assert.equal(data.entries[0].requester, null);
  assert.match(data.entries[0].artwork, /abcdefghijk/);
  requests = [];
  assert.deepEqual(JSON.parse((await request(url.pathname)).body).entries, []);
});

test("Discord trim persists independently of master volume and old queues use a safe default", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "srp-discord-volume-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "queue.json");
  await writeFile(
    file,
    JSON.stringify({ current: null, pending: [], volume: 30 }),
  );
  const queue = new RequestQueue(file, {});
  assert.equal(queue.state.discordVolume, 75);
  queue.discordVolume(20);
  queue.discordMonitor("auto");
  queue.volume(50);
  queue.discordVolume(-1);
  queue.discordVolume(101);
  const reopened = new RequestQueue(file, {});
  assert.equal(reopened.state.volume, 50);
  assert.equal(reopened.state.discordVolume, 20);
  assert.equal(reopened.state.discordMonitor, "auto");
  reopened.discordVolume(0);
  assert.equal(new RequestQueue(file, {}).state.discordVolume, 0);
});
