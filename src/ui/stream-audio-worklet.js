"use strict";

const packetFrames = 1024;
const channels = 2;

class StreamAudioCapture extends AudioWorkletProcessor {
  packet = new Float32Array(packetFrames * channels);
  offset = 0;

  process([input]) {
    const [left, right = left] = input ?? [];
    if (!left) return true;
    for (let index = 0; index < left.length; index++) {
      this.packet[this.offset++] = left[index];
      this.packet[this.offset++] = right[index];
      if (this.offset === this.packet.length) {
        this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
        this.packet = new Float32Array(packetFrames * channels);
        this.offset = 0;
      }
    }
    return true;
  }
}

class StreamAudioPlayback extends AudioWorkletProcessor {
  packets = [];
  offset = 0;
  playing = false;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data === "reset") {
        this.packets.length = 0;
        this.offset = 0;
        this.playing = false;
      } else if (
        data.byteLength ===
        packetFrames * channels * Float32Array.BYTES_PER_ELEMENT
      ) {
        if (this.packets.length >= 12) {
          this.packets.shift();
          this.offset = 0;
        }
        this.packets.push(new Float32Array(data));
      }
    };
  }

  process(_inputs, [[left, right]]) {
    if (!this.playing) {
      if (this.packets.length < 5) return true;
      this.playing = true;
      this.port.postMessage("playing");
    }
    for (let frame = 0; frame < left.length; frame++) {
      const packet = this.packets[0];
      if (!packet) {
        this.playing = false;
        this.port.postMessage("buffering");
        break;
      }
      left[frame] = packet[this.offset++];
      right[frame] = packet[this.offset++];
      if (this.offset === packet.length) {
        this.packets.shift();
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("stream-audio-capture", StreamAudioCapture);
registerProcessor("stream-audio-playback", StreamAudioPlayback);
