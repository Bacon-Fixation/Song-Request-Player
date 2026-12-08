const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createCooldowns } = require("../src/cooldowns.cjs");
const { createRequests } = require("../src/requests.cjs");
const { createOverlayPlayback } = require("../src/obs-overlay.cjs");
const { createYouTube } = require("../src/youtube.cjs");

test("cooldown entries expire while the player is idle", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100 });
  const cooldowns = createCooldowns();
  cooldowns.set("viewer", 2000);
  assert.equal(cooldowns.has("viewer"), true);
  t.mock.timers.tick(30_000);
  assert.equal(cooldowns.has("viewer", 100), false);
});

test("chat metadata bursts are bounded and release their slots after failure", async () => {
  const queue = { limits: {}, checkCapacity() {} };
  const lookups = [];
  const requests = createRequests(queue, {
    search() {
      const lookup = Promise.withResolvers();
      lookups.push(lookup);
      return lookup.promise;
    },
  });
  const submit = (id) => requests.add("Example song", { source: "twitch", id });
  const pending = Promise.allSettled(
    Array.from({ length: 16 }, (_, id) => submit(id)),
  );
  await assert.rejects(submit(16), /checking several requests/);
  assert.equal(lookups.length, 16);
  for (const lookup of lookups) lookup.resolve([]);
  assert.ok((await pending).every((result) => result.status === "rejected"));

  const retry = submit(16);
  assert.equal(lookups.length, 17);
  lookups.at(-1).resolve([]);
  await assert.rejects(retry, /No matching track/);
});

test("overlay cancels waveform downloads when playback changes or clears", () => {
  const signals = [];
  const overlay = createOverlayPlayback(
    Date.now,
    (_url, { signal }) =>
      new Promise((_, reject) => {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  const entry = (id) => ({ id, track: { provider: "soundcloud" } });
  const first = entry("first");
  const next = entry("next");
  const waveformUrl = "https://wave.sndcdn.com/sample_m.json";
  overlay.start(first);
  overlay.sample(first, { waveformUrl });
  overlay.start(next);
  assert.equal(signals[0].aborted, true);
  overlay.sample(next, { waveformUrl });
  overlay.clear();
  assert.equal(signals[1].aborted, true);
  assert.equal(overlay.get(), undefined);
});

test("a rejected YouTube API request cancels its unread response body", async () => {
  let cancelled = 0;
  const youtube = createYouTube({
    key: "test",
    musicOnly: true,
    fetcher: async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled++;
          },
        }),
        { status: 403 },
      ),
  });
  await assert.rejects(youtube.search("Example song"), /quota/);
  assert.equal(cancelled, 1);
});
