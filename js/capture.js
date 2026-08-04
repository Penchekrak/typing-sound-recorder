const AUDIO_CONSTRAINTS = {
  audio: {
    channelCount: 1,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
};

function nowIso() {
  return new Date().toISOString();
}

/** Return microphone choices without opening a stream. Labels are available after permission. */
export async function listAudioInputDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) {
    throw new Error("Audio input enumeration is not available in this browser.");
  }
  return (await navigator.mediaDevices.enumerateDevices())
    .filter((device) => device.kind === "audioinput")
    .map((device) => ({ deviceId: device.deviceId, label: device.label || "Microphone", groupId: device.groupId }));
}

/**
 * Collects a stitched, mono Float32 recording at the AudioContext's native rate.
 * `getSampleIndex()` maps AudioContext time into the stitched sample timeline,
 * so keyboard events do not inherit AudioWorklet postMessage latency.
 */
export class AudioCapture {
  constructor({ deviceId = null, checkpointWriter = null } = {}) {
    this.audioContext = null;
    this.stream = null;
    this.workletNode = null;
    this.sourceNode = null;
    this.silentGain = null;
    this.chunks = [];
    this.channels = 1;
    this.inputChannels = 1;
    this.sampleRate = 48000;
    this.deviceLabel = "unknown";
    this.selectedDeviceId = deviceId;
    this.totalFrames = 0;
    this.totalBytes = 0;
    this.state = "idle";
    this.timelineSegments = [];
    this.level = { peak: 0, rms: 0, clippedFrames: 0, clipping: false };
    this.checkpointWriter = checkpointWriter;
    this.onFrame = null;
    this.onProgress = null;
    this.onLevel = null;
    this.onClip = null;
    this.onError = null;
    this._stopPromise = null;
    this._resolveStop = null;
    this._startResolvers = new Map();
  }

  get durationSeconds() {
    return this.sampleRate ? this.totalFrames / this.sampleRate : 0;
  }

  get byteLength() {
    return this.totalBytes;
  }

  setDevice(deviceId) {
    if (this.state === "recording" || this.state === "paused") {
      throw new Error("Choose a microphone before recording starts.");
    }
    this.selectedDeviceId = deviceId || null;
  }

  setCheckpointWriter(checkpointWriter) {
    this.checkpointWriter = checkpointWriter;
  }

  async init({ deviceId = this.selectedDeviceId } = {}) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("getUserMedia is not available in this browser.");
    }
    if (this.audioContext) {
      return this;
    }
    const audio = { ...AUDIO_CONSTRAINTS.audio };
    if (deviceId) {
      audio.deviceId = { exact: deviceId };
    }
    this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    const track = this.stream.getAudioTracks()[0];
    const settings = track?.getSettings?.() || {};
    this.deviceLabel = track?.label || "unknown";
    this.selectedDeviceId = settings.deviceId || deviceId || null;
    this.inputChannels = settings.channelCount || 1;
    this.audioContext = new AudioContext();
    this.sampleRate = this.audioContext.sampleRate;
    await this.audioContext.audioWorklet.addModule(new URL("./recorder-worklet.js", import.meta.url));
    this.sourceNode = this.audioContext.createMediaStreamSource(this.stream);
    this.workletNode = new AudioWorkletNode(this.audioContext, "recorder-worklet", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
    this.silentGain = this.audioContext.createGain();
    this.silentGain.gain.value = 0;
    this.workletNode.port.onmessage = (event) => this.#handleMessage(event.data);
    this.sourceNode.connect(this.workletNode);
    this.workletNode.connect(this.silentGain);
    this.silentGain.connect(this.audioContext.destination);
    return this;
  }

  reset() {
    if (this.state === "recording" || this.state === "paused") {
      throw new Error("Stop the current recording before resetting it.");
    }
    this.chunks = [];
    this.totalFrames = 0;
    this.totalBytes = 0;
    this.timelineSegments = [];
    this.level = { peak: 0, rms: 0, clippedFrames: 0, clipping: false };
    this.state = this.audioContext ? "ready" : "idle";
  }

  start() {
    if (!this.workletNode) {
      throw new Error("Audio capture is not initialized.");
    }
    if (this.state === "stopped" || this.state === "idle") {
      this.reset();
    }
    if (this.state === "recording") {
      return Promise.resolve();
    }
    this.state = "starting";
    const segment = this.#openSegment();
    const started = new Promise((resolve) => this._startResolvers.set(segment.id, resolve));
    this.workletNode.port.postMessage({ command: "start", segmentId: segment.id });
    return started;
  }

  pause() {
    if (this.state !== "recording") {
      return;
    }
    this.#closeSegment();
    this.state = "paused";
    this.workletNode.port.postMessage({ command: "pause" });
  }

  resume() {
    if (this.state !== "paused") {
      return Promise.resolve();
    }
    this.state = "starting";
    const segment = this.#openSegment();
    const started = new Promise((resolve) => this._startResolvers.set(segment.id, resolve));
    this.workletNode.port.postMessage({ command: "start", segmentId: segment.id });
    return started;
  }

  stop() {
    if (this.state === "recording") {
      this.#closeSegment();
    }
    if (this.workletNode) {
      this._stopPromise ||= new Promise((resolve) => { this._resolveStop = resolve; });
      this.workletNode.port.postMessage({ command: "stop" });
    }
    this.state = this.workletNode ? "stopping" : "stopped";
  }

  /** Stop, flush any draft writer, then release microphone and audio resources. */
  async finish() {
    this.stop();
    await this._stopPromise;
    this.#clampTimeline();
    this.state = "stopped";
    try {
      await this.checkpointWriter?.flush?.({ final: true, capture: this.getCaptureFacts() });
    } catch (error) {
      // The in-memory PCM remains usable even when persistence is unavailable.
      this.onError?.(error);
    }
    await this.release();
    return this.getCaptureFacts();
  }

  getSampleIndex() {
    return this.getEventTimestamp().sampleIndex;
  }

  /**
   * Map a DOM event at `AudioContext.currentTime` into the stitched capture
   * timeline. This avoids AudioWorklet message-delivery latency on key events.
   */
  getEventTimestamp(contextTime = this.audioContext?.currentTime) {
    const segment = this.timelineSegments.at(-1);
    let sampleIndex = this.totalFrames;
    if (this.state === "recording" && segment?.contextStartTime != null && Number.isFinite(contextTime)) {
      const startSample = segment.startSample ?? this.totalFrames;
      sampleIndex = startSample + Math.max(0, Math.round((contextTime - segment.contextStartTime) * this.sampleRate));
    }
    return { sampleIndex, timestampSeconds: sampleIndex / this.sampleRate };
  }

  /** Clamp an event index after capture finalizes, retaining valid raw data on any mismatch. */
  clampEventSampleIndex(sampleIndex) {
    return Math.max(0, Math.min(Math.round(sampleIndex), this.totalFrames));
  }

  getTimeline() {
    return {
      sampleRate: this.sampleRate,
      frames: this.totalFrames,
      durationSeconds: this.durationSeconds,
      segments: this.timelineSegments.map(({ index, startSample, endSample, startedAt, endedAt }) => ({
        index, startSample, endSample, startedAt, endedAt,
      })),
    };
  }

  getCaptureFacts() {
    return {
      sampleRate: this.sampleRate,
      storedChannels: 1,
      inputChannels: this.inputChannels,
      frames: this.totalFrames,
      durationSeconds: this.durationSeconds,
      byteLength: this.totalBytes,
      deviceId: this.selectedDeviceId,
      deviceLabel: this.deviceLabel,
      timeline: this.getTimeline(),
      level: { ...this.level },
    };
  }

  getInterleavedAudio() {
    const merged = new Float32Array(this.totalFrames);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }

  getChannelMajorAudio() {
    return [this.getInterleavedAudio()];
  }

  async release() {
    if (this.state !== "stopped") this.stop();
    this.sourceNode?.disconnect();
    this.workletNode?.disconnect();
    this.silentGain?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    const context = this.audioContext;
    this.audioContext = null;
    this.stream = null;
    this.workletNode = null;
    this.sourceNode = null;
    this.silentGain = null;
    this._resolveStop?.();
    this._resolveStop = null;
    this._stopPromise = null;
    for (const resolve of this._startResolvers.values()) resolve();
    this._startResolvers.clear();
    if (context && context.state !== "closed") {
      await context.close();
    }
    this.state = "idle";
  }

  dispose() {
    return this.release();
  }

  #openSegment() {
    const segment = {
      id: this.timelineSegments.length,
      index: this.timelineSegments.length,
      startSample: null,
      endSample: null,
      startedAt: nowIso(),
      endedAt: null,
      contextStartTime: null,
    };
    this.timelineSegments.push(segment);
    return segment;
  }

  #closeSegment() {
    const segment = this.timelineSegments.at(-1);
    if (segment && segment.endedAt == null) {
      segment.endedAt = nowIso();
    }
  }

  #handleMessage(message) {
    if (message?.type === "started") {
      const segment = this.timelineSegments.find((candidate) => candidate.id === message.segmentId);
      if (segment) {
        segment.contextStartTime = message.frame / this.sampleRate;
        segment.startSample = this.totalFrames;
      }
      this.state = "recording";
      this._startResolvers.get(message.segmentId)?.();
      this._startResolvers.delete(message.segmentId);
      return;
    }
    if (message?.type === "stopped") {
      this._resolveStop?.();
      this._resolveStop = null;
      return;
    }
    if (message?.type === "level") {
      const frames = message.frames || 0;
      const level = {
        peak: message.peak || 0,
        rms: frames ? Math.sqrt((message.sumSquares || 0) / frames) : 0,
        clippedFrames: message.clippedFrames || 0,
        clipping: Boolean(message.clippedFrames),
      };
      this.onLevel?.(level, {
        sampleIndex: this.getEventTimestamp().sampleIndex,
        frames: 0,
        durationSeconds: this.durationSeconds,
        byteLength: this.totalBytes,
        level,
        monitoring: true,
      });
      return;
    }
    if (message?.type !== "pcm" || !["starting", "recording", "paused", "stopping"].includes(this.state)) {
      return;
    }
    const packed = new Float32Array(message.buffer);
    const segment = this.timelineSegments.find((candidate) => candidate.id === message.segmentId) || this.timelineSegments.at(-1);
    if (segment?.startSample == null) segment.startSample = this.totalFrames;
    this.inputChannels = Math.max(this.inputChannels, message.inputChannels || 1);
    this.chunks.push(packed);
    this.totalFrames += packed.length;
    this.totalBytes += packed.byteLength;
    if (segment) segment.endSample = this.totalFrames;
    this.#updateLevel(message);
    const progress = {
      sampleIndex: this.totalFrames,
      frames: packed.length,
      durationSeconds: this.durationSeconds,
      byteLength: this.totalBytes,
      level: { ...this.level },
    };
    this.onFrame?.(this.totalFrames, this.durationSeconds, progress);
    this.onProgress?.(progress);
    this.onLevel?.(progress.level, progress);
    if (message.clippedFrames) {
      this.onClip?.(progress.level, progress);
    }
    try {
      this.checkpointWriter?.append?.(packed, progress);
    } catch (error) {
      this.onError?.(error);
    }
  }

  #updateLevel({ peak = 0, sumSquares = 0, clippedFrames = 0, frames = 0 }) {
    this.level.peak = Math.max(this.level.peak, peak);
    this.level.clippedFrames += clippedFrames;
    this.level.clipping = this.level.clippedFrames > 0;
    this.level.rms = frames ? Math.sqrt(sumSquares / frames) : this.level.rms;
  }

  #clampTimeline() {
    let previousEnd = 0;
    for (const segment of this.timelineSegments) {
      segment.startSample = Math.min(Math.max(segment.startSample ?? previousEnd, previousEnd), this.totalFrames);
      if (segment.endSample == null) segment.endSample = this.totalFrames;
      segment.endSample = Math.min(Math.max(segment.endSample, segment.startSample), this.totalFrames);
      previousEnd = segment.endSample;
    }
  }
}
