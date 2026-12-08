const assert = require("node:assert/strict");
const test = require("node:test");
const { access, mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { once, EventEmitter } = require("node:events");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  createYouTubeAudio,
  clearAbandonedYouTubeAudio,
} = require("../src/youtube-audio.cjs");
const { createYouTube } = require("../src/youtube.cjs");
const { parseTrack } = require("../src/links.cjs");

const track = parseTrack("https://youtu.be/abcdefghijk");
const entry = { id: "queue-entry", track };
const nextEntry = {
  id: "next-entry",
  track: parseTrack("https://youtu.be/lmnopqrstuv"),
};

test("startup removes abandoned download directories and leaves unrelated files alone", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "song-player-stale-audio-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const abandoned = await mkdtemp(join(directory, "track-"));
  await writeFile(join(abandoned, "track.m4a.part"), "partial audio");
  const unrelated = join(directory, "unrelated");
  await mkdir(unrelated);
  const otherFile = join(directory, "track-123456");
  await writeFile(otherFile, "not a cache directory");
  await clearAbandonedYouTubeAudio(directory);
  await assert.rejects(access(abandoned), { code: "ENOENT" });
  await access(unrelated);
  await access(otherFile);
});

async function fixture(t, run) {
  const directory = await mkdtemp(join(tmpdir(), "song-player-test-audio-"));
  const audio = createYouTubeAudio(directory, {
    find: async () => "yt-dlp",
    run,
  });
  t.after(async () => {
    await audio.close();
    await rm(directory, { recursive: true, force: true });
  });
  return audio;
}

test("yt-dlp prepares an audio file once and serves it only for the matching queue entry", async (t) => {
  const run = t.mock.fn(async (_binary, args, options) => {
    assert.deepEqual(args.slice(-2), ["--", track.url]);
    assert.ok(
      args.includes("--ignore-config") && args.includes("--no-playlist"),
    );
    assert.equal(args[args.indexOf("--print") + 1], "after_move:%(title)j");
    assert.ok(args.includes("--no-simulate"));
    await writeFile(join(options.cwd, "track.m4a"), "simulated audio");
    return { stdout: JSON.stringify('Canción "En Vivo" ♫') + "\n" };
  });
  const audio = await fixture(t, run);
  const [id, repeated] = await Promise.all([
    audio.prepare(entry),
    audio.prepare(entry),
  ]);
  assert.equal(id, repeated);
  assert.equal(run.mock.callCount(), 1);
  const file = audio.fileFor(entry, id);
  assert.ok(file.endsWith("track.m4a"));
  const renamed = {
    ...entry,
    track: { ...track, title: 'Canción "En Vivo" ♫' },
  };
  audio.clearUnless(renamed);
  assert.equal(await audio.prepare(renamed), id);
  assert.equal(audio.fileFor(renamed, id), file);
  assert.equal(audio.titleFor(renamed, id), 'Canción "En Vivo" ♫');
  assert.equal(
    audio.fileFor({ ...entry, id: "another-request" }, id),
    undefined,
  );
  assert.equal(
    audio.fileFor({ ...entry, track: nextEntry.track }, id),
    undefined,
  );
  audio.clearUnless();
  assert.equal(audio.fileFor(entry, id), undefined);
  await audio.close();
  await assert.rejects(access(file), { code: "ENOENT" });
});

test("skipping aborts a pending yt-dlp process and removes its partial file", async (t) => {
  const events = new EventEmitter();
  const audio = await fixture(t, async (_binary, _args, { cwd, signal }) => {
    await writeFile(join(cwd, "track.webm.part"), "partial audio");
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      events.emit("started", cwd);
    });
  });
  const started = once(events, "started");
  const pending = audio.prepare(entry);
  const [directory] = await started;
  audio.clearUnless(nextEntry);
  await assert.rejects(pending, /no longer active/);
  await audio.close();
  await assert.rejects(access(directory), { code: "ENOENT" });
});

test("advancing reuses the next song download even if it is still in progress", async (t) => {
  const events = new EventEmitter();
  let finishNext;
  const run = t.mock.fn(async (_binary, args, { cwd }) => {
    if (args.at(-1) === nextEntry.track.url) {
      await new Promise((resolve) => {
        finishNext = resolve;
        events.emit("preloading");
      });
    }
    await writeFile(join(cwd, "track.m4a"), "simulated audio");
    return {
      stdout:
        args.at(-1) === nextEntry.track.url ? '"Next song"\n' : "unavailable\n",
    };
  });
  const audio = await fixture(t, run);
  const currentId = await audio.prepare(entry);
  assert.equal(audio.titleFor(entry, currentId), undefined);
  const currentFile = audio.fileFor(entry, currentId);
  const started = once(events, "preloading");
  const preloaded = audio.prepare(nextEntry);
  await started;
  audio.clearUnless(nextEntry);
  finishNext();
  assert.equal(audio.fileFor(entry, currentId), undefined);
  const promoted = audio.prepare(nextEntry);
  assert.equal(promoted, preloaded);
  const nextId = await promoted;
  assert.ok(audio.fileFor(nextEntry, nextId));
  assert.equal(audio.titleFor(nextEntry, nextId), "Next song");
  assert.equal(run.mock.callCount(), 2);
  await audio.close();
  await assert.rejects(access(currentFile), { code: "ENOENT" });
});

test("changing the queue head drops stale preloads and failed preloads can retry", async (t) => {
  const events = new EventEmitter();
  let blockNext = true;
  let failNext = false;
  const run = t.mock.fn(async (_binary, args, { cwd, signal }) => {
    if (args.at(-1) === nextEntry.track.url && failNext)
      throw new Error("Simulated download failure");
    if (args.at(-1) === nextEntry.track.url && blockNext) {
      blockNext = false;
      await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
        events.emit("preloading");
      });
    }
    await writeFile(join(cwd, "track.m4a"), "simulated audio");
  });
  const audio = await fixture(t, run);
  const currentId = await audio.prepare(entry);
  const started = once(events, "preloading");
  const stale = audio.prepare(nextEntry);
  await started;
  audio.clearUnless(entry);
  await assert.rejects(stale, /no longer active/);
  assert.ok(audio.fileFor(entry, currentId));
  failNext = true;
  await assert.rejects(audio.prepare(nextEntry), /could not download/);
  failNext = false;
  audio.clearUnless(nextEntry);
  assert.ok(audio.fileFor(nextEntry, await audio.prepare(nextEntry)));
});

test("packaged playback uses both bundled executables without consulting PATH", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "song-player-packaged-"));
  const bundledDirectory = join(
    directory,
    "resources with spaces",
    "youtube-tools",
  );
  await mkdir(bundledDirectory, { recursive: true });
  const downloader = join(bundledDirectory, "yt-dlp.exe");
  const runtime = join(bundledDirectory, "node.exe");
  const find = t.mock.fn(async () => {
    throw new Error("Must use the bundled downloader");
  });
  const run = t.mock.fn(async (binary, args, options) => {
    assert.equal(binary, downloader);
    assert.ok(args.includes("--no-js-runtimes"));
    assert.equal(args[args.indexOf("--js-runtimes") + 1], `node:${runtime}`);
    await writeFile(join(options.cwd, "track.webm"), "simulated audio");
  });
  const audio = createYouTubeAudio(join(directory, "cache"), {
    bundledDirectory,
    find,
    run,
  });
  t.after(async () => {
    await audio.close();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(downloader, "", { mode: 0o700 });
  await assert.rejects(
    audio.prepare(entry),
    /bundled YouTube playback tools are missing/,
  );
  assert.equal(run.mock.callCount(), 0);
  await writeFile(runtime, "", { mode: 0o700 });
  const id = await audio.prepare(entry);
  assert.ok(audio.fileFor(entry, id).endsWith("track.webm"));
  assert.equal(run.mock.callCount(), 1);
  assert.equal(find.mock.callCount(), 0);
});

test("Windows source playback retries failed tool setup and reuses verified tools", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "song-player-source-tools-"));
  const bundledDirectory = join(directory, "tools");
  const downloader = join(bundledDirectory, "yt-dlp.exe");
  const runtime = join(bundledDirectory, "node.exe");
  let offline = true;
  const prepareTools = t.mock.fn(async (signal) => {
    assert.ok(signal instanceof AbortSignal);
    if (offline) throw new Error("Simulated network failure");
    await mkdir(bundledDirectory, { recursive: true });
    await writeFile(downloader, "", { mode: 0o700 });
    await writeFile(runtime, "", { mode: 0o700 });
  });
  const find = t.mock.fn(async () => {
    throw new Error("Must not consult PATH");
  });
  const run = t.mock.fn(async (binary, args, options) => {
    assert.equal(binary, downloader);
    assert.equal(args[args.indexOf("--js-runtimes") + 1], `node:${runtime}`);
    await writeFile(join(options.cwd, "track.m4a"), "simulated audio");
  });
  const audio = createYouTubeAudio(join(directory, "cache"), {
    bundledDirectory,
    prepareTools,
    find,
    run,
  });
  t.after(async () => {
    await audio.close();
    await rm(directory, { recursive: true, force: true });
  });
  await assert.rejects(audio.prepare(entry), /Check your connection/);
  offline = false;
  await audio.prepare(entry);
  await audio.prepare({ ...entry, id: "next" });
  assert.equal(prepareTools.mock.callCount(), 2);
  assert.equal(run.mock.callCount(), 2);
  assert.equal(find.mock.callCount(), 0);
});

test("yt-dlp search accepts a public video that disables embedding", async () => {
  const video = {
    id: track.mediaId,
    snippet: { title: "Track", liveBroadcastContent: "none" },
    status: { embeddable: false, privacyStatus: "public" },
  };
  const youtube = createYouTube({
    key: "test-key",
    embed: false,
    fetcher: async (url) => {
      if (url.pathname.endsWith("/search")) {
        assert.equal(url.searchParams.has("videoEmbeddable"), false);
        return {
          ok: true,
          json: async () => ({ items: [{ id: { videoId: video.id } }] }),
        };
      }
      return { ok: true, json: async () => ({ items: [video] }) };
    },
  });
  assert.equal(
    (await youtube.inspect({ ...track, embeddingBlocked: true }))
      .embeddingBlocked,
    undefined,
  );
  assert.equal((await youtube.search("Track"))[0].url, track.url);
});
