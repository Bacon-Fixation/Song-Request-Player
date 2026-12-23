const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

test("normalization lowers loud audio, bounds boosts, ignores silence, and resets for the next track", () => {
  const param = () => ({
    value: 1,
    cancelScheduledValues() {},
    setTargetAtTime(value) {
      this.value = value;
    },
    setValueAtTime(value) {
      this.value = value;
    },
  });
  const node = () => ({
    destinations: [],
    connect(next) {
      this.connected = next;
      this.destinations.push(next);
      return next;
    },
    disconnect() {
      this.connected = null;
    },
  });
  let measure;
  let level = 0;
  const gains = [];
  const limiter = Object.assign(node(), {
    threshold: param(),
    knee: param(),
    ratio: param(),
    attack: param(),
    release: param(),
  });
  const context = {
    currentTime: 0,
    sampleRate: 48000,
    destination: node(),
    createChannelSplitter: node,
    createMediaElementSource: node,
    createDynamicsCompressor: () => limiter,
    createGain() {
      const gain = Object.assign(node(), { gain: param() });
      gains.push(gain);
      return gain;
    },
    createAnalyser: () =>
      Object.assign(node(), {
        frequencyBinCount: 1024,
        getFloatTimeDomainData: (samples) => samples.fill(level),
        getByteFrequencyData: (samples) => samples.fill(90),
      }),
  };
  const source = readFileSync(
    join(__dirname, "../src/ui/normalization.js"),
    "utf8",
  );
  const create = runInNewContext(source + "\ncreateVolumeNormalizer", {
    setInterval(callback) {
      measure = callback;
      return 1;
    },
    clearInterval() {
      measure = undefined;
    },
  });
  const output = { host: node(), stream: node() };
  const normalizer = create(
    { paused: false, seeking: false, readyState: 4 },
    context,
    0.65,
    output,
  );
  const [adjustment, master] = gains;
  assert.deepEqual(gains[2].connected.destinations, [
    output.host,
    output.stream,
  ]);
  assert.equal(master.gain.value, 0.65);
  normalizer.start(true);
  assert.equal(adjustment.connected, limiter);
  measure();
  assert.equal(adjustment.gain.value, 1);
  assert.equal(normalizer.level(), 0);
  level = 0.5;
  measure();
  assert.ok(
    normalizer.visualize("spectrum").values.every((value) => value === 90),
  );
  const wave = normalizer.visualize("waveform");
  assert.equal(wave.values.length, 64);
  assert.ok(wave.values.every((value) => value === 192));
  assert.ok(normalizer.level() > 0.89 && normalizer.level() < 0.91);
  assert.ok(Math.abs(adjustment.gain.value - 0.2) < 0.001);
  normalizer.start(true);
  assert.equal(adjustment.gain.value, 1);
  level = 0.02;
  measure();
  assert.ok(Math.abs(adjustment.gain.value - 10 ** (9 / 20)) < 0.001);
  assert.equal(limiter.attack.value, 0.003);
  assert.equal(limiter.release.value, 0.15);
  assert.equal(limiter.knee.value, 0);
  normalizer.configure(-20, 9, 18, 25, 375, 12);
  assert.equal(limiter.attack.value, 0.025);
  assert.equal(limiter.release.value, 0.375);
  assert.equal(limiter.knee.value, 12);
  normalizer.volume(0.4);
  assert.equal(master.gain.value, 0.4);
  normalizer.start(false);
  assert.equal(adjustment.connected, master);
  assert.equal(adjustment.gain.value, 1);
  assert.equal(measure, undefined);
});
