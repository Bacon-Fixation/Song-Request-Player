"use strict";

function createVolumeNormalizer(audio, context, volume, streamOutput) {
  const gain = context.createGain();
  const limiter = context.createDynamicsCompressor();
  const master = context.createGain();
  const mix = context.createGain();
  const splitter = context.createChannelSplitter(2);
  const meters = [context.createAnalyser(), context.createAnalyser()];
  const samples = new Float32Array(8192);
  const output = context.createAnalyser();
  output.fftSize = 2048;
  const outputSamples = new Float32Array(output.fftSize);
  const frequencies = new Uint8Array(output.frequencyBinCount);
  let timer;
  let power;
  let targetDb = -20;
  let maxBoostDb = 9;
  let maxCutDb = 18;

  master.gain.value = volume;
  limiter.threshold.value = -3;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.15;
  gain.connect(limiter).connect(master).connect(mix).connect(output);
  output.connect(streamOutput?.host ?? context.destination);
  if (streamOutput) output.connect(streamOutput.stream);
  for (const [index, meter] of meters.entries()) {
    meter.fftSize = samples.length;
    splitter.connect(meter, index);
  }
  const source = context.createMediaElementSource(audio);
  source.connect(gain);
  source.connect(splitter);

  function measure() {
    if (audio.paused || audio.seeking || audio.readyState < 2) return;
    let loudest = 0;
    for (const meter of meters) {
      meter.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      loudest = Math.max(loudest, sum / samples.length);
    }
    // Ignore silence and very quiet passages so they cannot drive the gain up.
    if (loudest < 10 ** (-45 / 10)) return;
    power =
      power === undefined
        ? loudest
        : power + (loudest - power) * (loudest > power ? 0.45 : 0.12);
    const changeDb = Math.max(
      -maxCutDb,
      Math.min(maxBoostDb, targetDb - 10 * Math.log10(power)),
    );
    const target = 10 ** (changeDb / 20);
    gain.gain.setTargetAtTime(
      target,
      context.currentTime,
      target < gain.gain.value ? 0.1 : 0.35,
    );
  }

  function stop() {
    clearInterval(timer);
    power = undefined;
    gain.gain.cancelScheduledValues(context.currentTime);
    gain.gain.setValueAtTime(1, context.currentTime);
  }

  function visualize(mode) {
    const ready = !audio.paused && !audio.seeking && audio.readyState >= 2;
    if (mode === "waveform") {
      if (ready) output.getFloatTimeDomainData(outputSamples);
      else outputSamples.fill(0);
      let start = 0;
      while (
        start < 512 &&
        !(outputSamples[start] <= 0 && outputSamples[start + 1] > 0)
      )
        start++;
      const values = Array.from({ length: 64 }, (_, index) =>
        Math.round(
          128 +
            Math.max(-1, Math.min(1, outputSamples[start + index * 12])) * 127,
        ),
      );
      return { mode, values };
    }
    if (mode === "spectrum") {
      if (ready) output.getByteFrequencyData(frequencies);
      else frequencies.fill(0);
      const binWidth = context.sampleRate / output.fftSize;
      const maxHz = Math.min(12000, context.sampleRate / 2);
      const binAt = (index) =>
        Math.min(
          frequencies.length - 1,
          Math.max(
            1,
            Math.floor((45 * (maxHz / 45) ** (index / 28)) / binWidth),
          ),
        );
      const values = Array.from({ length: 28 }, (_, index) => {
        const first = binAt(index);
        const end = Math.max(first + 1, binAt(index + 1));
        let peak = 0;
        for (let bin = first; bin < end; bin++)
          peak = Math.max(peak, frequencies[bin]);
        return peak;
      });
      return { mode, values };
    }
  }

  return {
    resume() {
      return context.resume();
    },
    visualize,
    fade(value, seconds = 0) {
      const at = context.currentTime;
      const parameter = mix.gain;
      if (seconds > 0) {
        parameter.cancelAndHoldAtTime(at);
        parameter.linearRampToValueAtTime(value, at + seconds);
      } else {
        parameter.cancelScheduledValues(at);
        parameter.setValueAtTime(value, at);
      }
    },
    volume(value) {
      master.gain.setTargetAtTime(value, context.currentTime, 0.015);
    },
    level() {
      if (audio.paused || audio.seeking || audio.readyState < 2) return 0;
      output.getFloatTimeDomainData(outputSamples);
      let power = 0;
      for (const sample of outputSamples) power += sample * sample;
      const decibels = 10 * Math.log10(power / outputSamples.length);
      return Math.max(0, Math.min(1, (decibels + 60) / 60));
    },
    configure(target, boost, cut, attack = 3, release = 150, knee = 0) {
      limiter.attack.value = attack / 1000;
      limiter.release.value = release / 1000;
      limiter.knee.value = knee;
      targetDb = target;
      maxBoostDb = boost;
      maxCutDb = cut;
    },
    start(enabled) {
      stop();
      // Bypass the compressor as well when normalization is disabled.
      gain.disconnect();
      gain.connect(enabled ? limiter : master);
      if (enabled) timer = setInterval(measure, 200);
    },
    stop,
  };
}
