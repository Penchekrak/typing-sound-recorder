class RecorderWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.segmentId = null;
    this.levelCountdown = 0;
    this.buffers = [];
    this.bufferedFrames = 0;
    this.bufferedPeak = 0;
    this.bufferedSquares = 0;
    this.bufferedClipped = 0;
    this.inputChannels = 1;
    this.port.onmessage = ({ data }) => {
      if (data.command === "start") {
        this.segmentId = data.segmentId;
        this.recording = true;
        this.port.postMessage({ type: "started", segmentId: this.segmentId, frame: currentFrame });
      }
      if (data.command === "pause") {
        this.flushPcm();
        this.recording = false;
      }
      if (data.command === "stop") {
        this.flushPcm();
        this.recording = false;
        this.port.postMessage({ type: "stopped", frame: currentFrame });
      }
    };
  }

  flushPcm() {
    if (!this.bufferedFrames) return;
    const mono = new Float32Array(this.bufferedFrames);
    let offset = 0;
    for (const buffer of this.buffers) {
      mono.set(buffer, offset);
      offset += buffer.length;
    }
    this.port.postMessage({
      type: "pcm",
      segmentId: this.segmentId,
      inputChannels: this.inputChannels,
      frames: this.bufferedFrames,
      peak: this.bufferedPeak,
      sumSquares: this.bufferedSquares,
      clippedFrames: this.bufferedClipped,
      buffer: mono.buffer,
    }, [mono.buffer]);
    this.buffers = [];
    this.bufferedFrames = 0;
    this.bufferedPeak = 0;
    this.bufferedSquares = 0;
    this.bufferedClipped = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input?.length || !input[0]) return true;
    const inputChannels = input.length;
    const frames = input[0].length;
    const mono = new Float32Array(frames);
    let peak = 0;
    let sumSquares = 0;
    let clippedFrames = 0;
    for (let frame = 0; frame < frames; frame += 1) {
      let value = 0;
      for (let channel = 0; channel < inputChannels; channel += 1) value += input[channel][frame] || 0;
      value /= inputChannels;
      mono[frame] = value;
      const magnitude = Math.abs(value);
      peak = Math.max(peak, magnitude);
      sumSquares += value * value;
      if (magnitude >= 0.999) clippedFrames += 1;
    }
    if (!this.recording) {
      if (this.levelCountdown-- <= 0) {
        this.levelCountdown = 7;
        this.port.postMessage({ type: "level", inputChannels, frames, peak, sumSquares, clippedFrames });
      }
      return true;
    }
    this.buffers.push(mono);
    this.bufferedFrames += frames;
    this.bufferedPeak = Math.max(this.bufferedPeak, peak);
    this.bufferedSquares += sumSquares;
    this.bufferedClipped += clippedFrames;
    this.inputChannels = Math.max(this.inputChannels, inputChannels);
    if (this.bufferedFrames >= 1024) this.flushPcm();
    return true;
  }
}

registerProcessor("recorder-worklet", RecorderWorkletProcessor);
