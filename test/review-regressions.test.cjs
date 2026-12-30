const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { RequestQueue } = require("../src/queue.cjs");
const { localAudioId, playbackUrl, currentPlayback } = require("../src/playback-identity.cjs");
const { protectedDataFiles } = require("../src/export-destination.cjs");
const { saveQueueFile } = require("../src/queue-backup.cjs");
const { openSettings } = require("../src/settings.cjs");
const { connectionEnabled } = require("../src/service-connections.cjs");

const host = { source: "desktop", id: "host", name: "Host" };
const limits = { total: 50, perViewer: 3, cooldownMs: 0 };
async function fixture(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), "srp-review-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("replacing a local file preserves the queue ID but invalidates stale playback URLs", async (t) => {
  const dir = await fixture(t);
  const queue = new RequestQueue(join(dir, "queue.json"), limits);
  const track = (name) => ({ provider: "local", title: name, url: pathToFileURL(join(dir, name + ".wav")).href });
  const first = queue.addTrack(track("first"), host);
  queue.start();
  const base = "http://127.0.0.1:12345/private/";
  const oldUrl = playbackUrl(first, base);
  queue.replace(first.id, track("second"));
  const next = queue.state.current;
  const newUrl = playbackUrl(next, base);
  assert.equal(next.id, first.id);
  assert.notEqual(localAudioId(first), localAudioId(next));
  assert.notEqual(oldUrl, newUrl);
  assert.equal(currentPlayback(next, first.id, oldUrl, base), undefined);
  assert.equal(currentPlayback(next, first.id, newUrl, base), next);
  assert.equal(currentPlayback(null, undefined, undefined, base), undefined);
  assert.equal(playbackUrl({ ...next, track: { ...next.track, title: "Renamed" } }, base), newUrl);
});

test("queue and settings exports cannot overwrite live session and audio state files", async (t) => {
  const dir = await fixture(t);
  const queue = new RequestQueue(join(dir, "queue.json"), limits);
  queue.add("https://youtu.be/abcdefghijk", host);
  const settings = await openSettings(join(dir, "settings.json"), join(dir, ".env"), {}, {});
  for (const name of ["spotify-session.json", "obs-audio-key", "audio-picker.json", "use-local-credential-profile"]) {
    const target = join(dir, name);
    await fs.writeFile(target, "preserve this file");
    await assert.rejects(saveQueueFile(target, queue.state, protectedDataFiles(dir)), /separate file/);
    await assert.rejects(settings.exportFile(target, false), /separate JSON file/);
    assert.equal(await fs.readFile(target, "utf8"), "preserve this file");
  }
  const alias = join(dir, "alias");
  const realpath = fs.realpath;
  t.mock.method(fs, "realpath", (path) => realpath(path === alias ? dir : path));
  await assert.rejects(settings.exportFile(join(alias, "settings.json"), false), /separate JSON file/);
  await settings.exportFile(join(dir, "export.json"), false);
  assert.equal(JSON.parse(await fs.readFile(join(dir, "export.json"), "utf8")).version, 1);
});

test("malformed stored track sources and duplicated IDs preserve the corrupt queue for recovery", async (t) => {
  const dir = await fixture(t);
  const path = join(dir, "queue.json");
  const queue = new RequestQueue(path, limits);
  queue.add("https://youtu.be/abcdefghijk", host);
  const saved = queue.state;
  for (const invalid of [
    { ...saved, pending: [saved.pending[0], saved.pending[0]] },
    { ...saved, pending: [{ ...saved.pending[0], track: { ...saved.pending[0].track, url: "https://example.test/not-a-track" } }] },
    { ...saved, pending: [{ ...saved.pending[0], track: { provider: "local", title: "Not audio", url: "file:///not-a-song.txt" } }] },
  ]) {
    const content = JSON.stringify(invalid);
    await fs.writeFile(path, content);
    const recovered = new RequestQueue(path, limits);
    assert.deepEqual(recovered.state.pending, []);
    assert.equal(await fs.readFile(recovered.recoveredFile, "utf8"), content);
  }
});

test("only known service keys can be enabled", () => {
  assert.equal(connectionEnabled({}, "constructor"), false);
  assert.equal(connectionEnabled({}, "toString"), false);
  assert.equal(connectionEnabled({}, "__proto__"), false);
  assert.equal(connectionEnabled({}, "twitchRewards"), true);
});
