/** Deterministic, client-side MFCC baseline analysis. */

export const BASELINE_VERSION = "browser-mfcc-logreg-v3-adaptive";
export const TARGET_RATE = 22050;

export const WINDOWING_PARAMETERS = Object.freeze({
  strategy: "capped_neighbor_midpoints",
  max_before_ms: 30,
  max_after_ms: 170,
  short_total_ms: 80,
  short_after_ms: 50,
});

const N_MFCC = 20;
const N_FFT = 512;
const HOP_LENGTH = 128;
const N_MELS = 128;
const EDITING_KEYS = new Set(["backspace", "delete", "enter", "tab"]);
const SCRIPTS = ["ru", "en"];

function mean(values) {
  if (!values.length) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

function std(values) {
  if (values.length < 2) return 0;
  const average = mean(values);
  let total = 0;
  for (const value of values) total += (value - average) ** 2;
  return Math.sqrt(total / values.length);
}

function hashString(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

class SeededRng {
  constructor(seed) { this.state = seed >>> 0; }
  next() {
    this.state = (1664525 * this.state + 1013904223) >>> 0;
    return this.state / 0x100000000;
  }
}

function shuffle(values, seed) {
  const output = values.slice();
  const rng = new SeededRng(seed);
  for (let index = output.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng.next() * (index + 1));
    [output[index], output[swap]] = [output[swap], output[index]];
  }
  return output;
}

export function toMono(channelMajor) {
  if (channelMajor.length === 1) return channelMajor[0];
  const mono = new Float32Array(channelMajor[0]?.length || 0);
  for (let frame = 0; frame < mono.length; frame += 1) {
    let sum = 0;
    for (const channel of channelMajor) sum += channel[frame] || 0;
    mono[frame] = sum / channelMajor.length;
  }
  return mono;
}

function gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) [x, y] = [y, x % y];
  return x;
}

export function resampleChannels(mono, sourceRate, targetRate = TARGET_RATE) {
  if (sourceRate === targetRate) return mono.slice();
  const factor = gcd(sourceRate, targetRate);
  const outputLength = Math.floor((mono.length * (targetRate / factor)) / (sourceRate / factor));
  const output = new Float32Array(outputLength);
  for (let index = 0; index < outputLength; index += 1) {
    const position = (index * sourceRate) / targetRate;
    const left = Math.floor(position);
    const right = Math.min(left + 1, mono.length - 1);
    output[index] = (mono[left] || 0) * (1 - (position - left)) + (mono[right] || 0) * (position - left);
  }
  return output;
}

function milliseconds(frames, sampleRate) {
  return (frames * 1000) / sampleRate;
}

/**
 * Assign every timestamped event a capped temporal cell. All recorded events
 * create boundaries, even when they are not eligible model labels.
 */
export function adaptiveEventWindows(events, { audioFrames, sampleRate = TARGET_RATE } = {}) {
  if (!Number.isFinite(audioFrames) || audioFrames < 0) throw new Error("Adaptive windows need a valid audio frame count");
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error("Adaptive windows need a valid sample rate");
  const timeline = (Array.isArray(events) ? events : [])
    .map((event, event_index) => ({ event_index, sample_index: event?.sample_index }))
    .filter(({ sample_index }) => Number.isFinite(sample_index))
    .map((entry) => ({ ...entry, sample_index: Math.max(0, Math.min(audioFrames, Math.round(entry.sample_index))) }))
    .sort((left, right) => left.sample_index - right.sample_index || left.event_index - right.event_index);
  const duplicateCounts = new Map();
  for (const entry of timeline) duplicateCounts.set(entry.sample_index, (duplicateCounts.get(entry.sample_index) || 0) + 1);
  const maxBefore = Math.round((WINDOWING_PARAMETERS.max_before_ms * sampleRate) / 1000);
  const maxAfter = Math.round((WINDOWING_PARAMETERS.max_after_ms * sampleRate) / 1000);
  const shortTotal = Math.round((WINDOWING_PARAMETERS.short_total_ms * sampleRate) / 1000);
  const shortAfter = Math.round((WINDOWING_PARAMETERS.short_after_ms * sampleRate) / 1000);

  return timeline.map((entry, position) => {
    const current = entry.sample_index;
    if (duplicateCounts.get(current) > 1) {
      return { ...entry, valid: false, reason: "duplicate_timestamp" };
    }
    const previous = timeline[position - 1]?.sample_index;
    const next = timeline[position + 1]?.sample_index;
    const leftBoundary = previous == null ? 0 : Math.floor((previous + current) / 2);
    const rightBoundary = next == null ? audioFrames : Math.floor((current + next) / 2);
    const start = Math.max(0, current - maxBefore, leftBoundary);
    const end = Math.min(audioFrames, current + maxAfter, rightBoundary);
    if (end <= start) return { ...entry, valid: false, reason: "empty_window", start, end };
    const durationFrames = end - start;
    const beforeFrames = current - start;
    const afterFrames = end - current;
    return {
      ...entry,
      valid: true,
      start,
      end,
      duration_frames: durationFrames,
      duration_ms: milliseconds(durationFrames, sampleRate),
      before_ms: milliseconds(beforeFrames, sampleRate),
      after_ms: milliseconds(afterFrames, sampleRate),
      short_window: durationFrames < shortTotal || afterFrames < shortAfter,
    };
  });
}

export function sliceWindow(audio, window) {
  if (!window?.valid) return new Float32Array();
  return audio.slice(window.start, window.end);
}

function hannWindow(length) {
  return Float32Array.from({ length }, (_, index) => 0.5 * (1 - Math.cos((2 * Math.PI * index) / (length - 1))));
}

function fftRadix2(real, imag) {
  const length = real.length;
  if (length <= 1) return;
  const half = length / 2;
  const evenReal = new Float32Array(half);
  const evenImag = new Float32Array(half);
  const oddReal = new Float32Array(half);
  const oddImag = new Float32Array(half);
  for (let index = 0; index < half; index += 1) {
    evenReal[index] = real[index * 2]; evenImag[index] = imag[index * 2];
    oddReal[index] = real[index * 2 + 1]; oddImag[index] = imag[index * 2 + 1];
  }
  fftRadix2(evenReal, evenImag); fftRadix2(oddReal, oddImag);
  for (let index = 0; index < half; index += 1) {
    const angle = (-2 * Math.PI * index) / length;
    const cos = Math.cos(angle); const sin = Math.sin(angle);
    const realPart = cos * oddReal[index] - sin * oddImag[index];
    const imagPart = sin * oddReal[index] + cos * oddImag[index];
    real[index] = evenReal[index] + realPart; imag[index] = evenImag[index] + imagPart;
    real[index + half] = evenReal[index] - realPart; imag[index + half] = evenImag[index] - imagPart;
  }
}

function stftPower(signal) {
  const pad = Math.floor(N_FFT / 2);
  const padded = new Float32Array(signal.length + pad * 2);
  padded.set(signal, pad);
  const frames = 1 + Math.floor((padded.length - N_FFT) / HOP_LENGTH);
  const bins = N_FFT / 2 + 1;
  const power = Array.from({ length: bins }, () => new Float32Array(frames));
  const window = hannWindow(N_FFT);
  for (let frame = 0; frame < frames; frame += 1) {
    const real = new Float32Array(N_FFT); const imag = new Float32Array(N_FFT);
    const offset = frame * HOP_LENGTH;
    for (let index = 0; index < N_FFT; index += 1) real[index] = padded[offset + index] * window[index];
    fftRadix2(real, imag);
    for (let bin = 0; bin < bins; bin += 1) power[bin][frame] = real[bin] ** 2 + imag[bin] ** 2;
  }
  return power;
}

function melFilterbank(sampleRate) {
  const bins = N_FFT / 2 + 1;
  const toMel = (hz) => 2595 * Math.log10(1 + hz / 700);
  const toHz = (mel) => 700 * (10 ** (mel / 2595) - 1);
  const min = toMel(0); const max = toMel(sampleRate / 2);
  const points = Array.from({ length: N_MELS + 2 }, (_, index) =>
    Math.floor(((N_FFT + 1) * toHz(min + ((max - min) * index) / (N_MELS + 1))) / sampleRate));
  const filters = Array.from({ length: N_MELS }, () => new Float32Array(bins));
  for (let mel = 0; mel < N_MELS; mel += 1) {
    const [left, center, right] = [points[mel], points[mel + 1], points[mel + 2]];
    for (let bin = left; bin < center; bin += 1) if (bin >= 0 && bin < bins && center !== left) filters[mel][bin] = (bin - left) / (center - left);
    for (let bin = center; bin < right; bin += 1) if (bin >= 0 && bin < bins && right !== center) filters[mel][bin] = (right - bin) / (right - center);
  }
  return filters;
}

export function mfccFeatures(clip, sampleRate = TARGET_RATE) {
  const power = stftPower(clip);
  const filters = melFilterbank(sampleRate);
  let maximum = 0;
  const mel = filters.map((filter) => {
    const row = new Float32Array(power[0].length);
    for (let frame = 0; frame < row.length; frame += 1) {
      for (let bin = 0; bin < filter.length; bin += 1) row[frame] += filter[bin] * power[bin][frame];
      maximum = Math.max(maximum, row[frame]);
    }
    return row;
  });
  const reference = maximum || 1;
  const mfcc = Array.from({ length: N_MFCC }, () => new Float32Array(mel[0].length));
  for (let coefficient = 0; coefficient < N_MFCC; coefficient += 1) {
    const scale = coefficient === 0 ? Math.sqrt(1 / N_MELS) : Math.sqrt(2 / N_MELS);
    for (let frame = 0; frame < mfcc[coefficient].length; frame += 1) {
      let sum = 0;
      for (let row = 0; row < N_MELS; row += 1) sum += 10 * Math.log10(Math.max(mel[row][frame], 1e-10) / reference) * Math.cos((Math.PI * coefficient * (row + 0.5)) / N_MELS);
      mfcc[coefficient][frame] = scale * sum;
    }
  }
  return Float32Array.from([...mfcc.map(mean), ...mfcc.map(std)]);
}

export function eventKey(event) {
  return event?.normalized_key ?? event?.normalizedKey ?? event?.key ?? null;
}

export function isEligibleKey(key) {
  return typeof key === "string" && (key.length === 1 || EDITING_KEYS.has(key));
}

export function scriptForEvent(event) {
  const declared = event?.script_context ?? event?.scriptContext;
  if (SCRIPTS.includes(declared)) return declared;
  const key = eventKey(event);
  if (/^[\u0400-\u04FF]$/u.test(key || "")) return "ru";
  if (/^[A-Za-z]$/u.test(key || "")) return "en";
  return null;
}

export function takeIdentity(take, index = 0) {
  const id = String(take?.id ?? take?.take_id ?? take?.takeId ?? `take-${index + 1}`);
  const hash = String(take?.hash ?? take?.take_hash ?? take?.takeHash ?? "");
  return { id, hash };
}

export function featureExtractionCacheKey(take, index = 0) {
  const { id, hash } = takeIdentity(take, index);
  return `${BASELINE_VERSION}:${id}:${hash}`;
}

function takeMono(take) {
  if (take?.mono instanceof Float32Array) return take.mono;
  if (take?.audio instanceof Float32Array) return take.audio;
  if (Array.isArray(take?.channelBuffers)) return toMono(take.channelBuffers);
  throw new Error("Each take needs mono Float32 audio (or channelBuffers)");
}

/** Extract serializable feature examples. A Map cache may be shared by the parent. */
export function extractTakeFeatures(take, { takeIndex = 0, cache = null, onProgress = null } = {}) {
  const cacheKey = featureExtractionCacheKey(take, takeIndex);
  if (cache?.has(cacheKey)) return cache.get(cacheKey);
  const { id: take_id, hash: take_hash } = takeIdentity(take, takeIndex);
  if (!Number.isFinite(take?.sampleRate) || take.sampleRate <= 0) throw new Error(`Take ${take_id} has no valid sampleRate`);
  const audio = resampleChannels(takeMono(take), take.sampleRate, TARGET_RATE);
  const scale = TARGET_RATE / take.sampleRate;
  const events = Array.isArray(take.events) ? take.events : [];
  const scaledEvents = events.map((event) => ({
    ...event,
    sample_index: Number.isFinite(event?.sample_index) ? Math.round(event.sample_index * scale) : event?.sample_index,
  }));
  const windows = adaptiveEventWindows(scaledEvents, { audioFrames: audio.length, sampleRate: TARGET_RATE });
  const windowsByEvent = new Map(windows.map((window) => [window.event_index, window]));
  const eligible = events.map((event, eventIndex) => ({ event, eventIndex, key: eventKey(event), script: scriptForEvent(event) }))
    .filter(({ event, key, script }) => event?.accepted !== false && isEligibleKey(key) && script);
  const examples = [];
  const excluded = [];
  for (let index = 0; index < eligible.length; index += 1) {
    const { event, eventIndex, key, script } = eligible[index];
    if (Number.isFinite(event.sample_index)) {
      const window = windowsByEvent.get(eventIndex);
      if (!window?.valid) {
        excluded.push({
          event_index: eventIndex,
          sample_index: event.sample_index,
          key,
          script_context: script,
          reason: window?.reason || "missing_window",
        });
      } else {
        examples.push({
          take_id, take_hash, event_index: eventIndex, sample_index: event.sample_index,
          key, script_context: script,
          window_start_sample: window.start,
          window_end_sample: window.end,
          window_duration_ms: window.duration_ms,
          window_before_ms: window.before_ms,
          window_after_ms: window.after_ms,
          short_window: window.short_window,
          features: Array.from(mfccFeatures(sliceWindow(audio, window)), Number),
        });
      }
    }
    onProgress?.({ stage: "features", take_id, take_hash, current: index + 1, total: eligible.length || 1, message: `Extracting ${take_id}: ${index + 1}/${eligible.length}` });
  }
  const output = {
    cache_key: cacheKey,
    take_id,
    take_hash,
    examples,
    windowing: {
      parameters: WINDOWING_PARAMETERS,
      eligible_events: eligible.length,
      examples: examples.length,
      short_examples: examples.filter((example) => example.short_window).length,
      zero_window_exclusions: excluded.length,
      excluded,
    },
  };
  cache?.set(cacheKey, output);
  return output;
}

export function stratifiedSplit(examples, seed = "baseline") {
  const byClass = new Map();
  for (const example of examples) {
    if (!byClass.has(example.key)) byClass.set(example.key, []);
    byClass.get(example.key).push(example);
  }
  const train = []; const test = []; const classSplits = [];
  for (const key of [...byClass.keys()].sort(compareStrings)) {
    const members = byClass.get(key).slice().sort((a, b) =>
      compareStrings(`${a.take_hash}\u0000${a.take_id}\u0000${a.sample_index}\u0000${a.event_index}`, `${b.take_hash}\u0000${b.take_id}\u0000${b.sample_index}\u0000${b.event_index}`));
    const testCount = Math.min(members.length - 1, Math.max(1, Math.round(0.2 * members.length)));
    const shuffled = shuffle(members, hashString(`${seed}:${key}`));
    test.push(...shuffled.slice(0, testCount)); train.push(...shuffled.slice(testCount));
    classSplits.push({ key, total: members.length, train: members.length - testCount, test: testCount });
  }
  return { train, test, class_splits: classSplits };
}

class StandardScaler {
  fit(matrix) {
    this.mean = Float64Array.from({ length: matrix[0].length }, (_, dim) => mean(matrix.map((row) => row[dim])));
    this.scale = Float64Array.from({ length: matrix[0].length }, (_, dim) => std(matrix.map((row) => row[dim])) || 1);
    return this;
  }
  transform(matrix) { return matrix.map((row) => row.map((value, dim) => (value - this.mean[dim]) / this.scale[dim])); }
}

class MultinomialLogisticRegression {
  constructor({ maxIter = 600, learningRate = 0.2, C = 1 } = {}) { Object.assign(this, { maxIter, learningRate, C }); }
  fit(matrix, labels, onProgress = null) {
    this.classes = [...new Set(labels)].sort(compareStrings);
    const target = new Map(this.classes.map((key, index) => [key, index]));
    const dimensions = matrix[0].length;
    this.weights = Array.from({ length: this.classes.length }, () => new Float64Array(dimensions));
    this.bias = new Float64Array(this.classes.length);
    for (let iteration = 0; iteration < this.maxIter; iteration += 1) {
      const gradient = this.weights.map(() => new Float64Array(dimensions)); const biasGradient = new Float64Array(this.classes.length);
      for (let sample = 0; sample < matrix.length; sample += 1) {
        const probabilities = this.probabilities(matrix[sample]);
        for (let output = 0; output < this.classes.length; output += 1) {
          const error = probabilities[output] - (target.get(labels[sample]) === output ? 1 : 0);
          biasGradient[output] += error;
          for (let dim = 0; dim < dimensions; dim += 1) gradient[output][dim] += error * matrix[sample][dim];
        }
      }
      const rate = this.learningRate / matrix.length;
      for (let output = 0; output < this.classes.length; output += 1) {
        this.bias[output] -= rate * biasGradient[output];
        for (let dim = 0; dim < dimensions; dim += 1) this.weights[output][dim] -= rate * (gradient[output][dim] + this.weights[output][dim] / this.C);
      }
      if (iteration % 25 === 0 || iteration === this.maxIter - 1) onProgress?.({ stage: "train", current: iteration + 1, total: this.maxIter, message: `Training ${iteration + 1}/${this.maxIter}` });
    }
    return this;
  }
  probabilities(row) {
    const logits = this.classes.map((_, output) => this.bias[output] + row.reduce((sum, value, dim) => sum + this.weights[output][dim] * value, 0));
    const maximum = Math.max(...logits); const values = logits.map((value) => Math.exp(value - maximum)); const total = values.reduce((sum, value) => sum + value, 0);
    return values.map((value) => value / total);
  }
}

function accuracy(yTrue, yPred) { return yTrue.length ? yTrue.filter((label, index) => label === yPred[index]).length / yTrue.length : 0; }
function macroF1(yTrue, yPred, labels) {
  return mean(labels.map((label) => {
    let tp = 0; let fp = 0; let fn = 0;
    for (let index = 0; index < yTrue.length; index += 1) {
      if (yTrue[index] === label && yPred[index] === label) tp += 1;
      else if (yPred[index] === label) fp += 1;
      else if (yTrue[index] === label) fn += 1;
    }
    const precision = tp / (tp + fp) || 0; const recall = tp / (tp + fn) || 0;
    return (2 * precision * recall) / (precision + recall) || 0;
  }));
}
function topK(yTrue, probabilities, labels, k = 3) {
  return yTrue.length ? yTrue.filter((label, index) => probabilities[index].map((value, classIndex) => ({ value, key: labels[classIndex] })).sort((a, b) => b.value - a.value).slice(0, k).some((entry) => entry.key === label)).length / yTrue.length : 0;
}

export function centroidCorrelation(xTrain, yTrain, labels) {
  const centroids = labels.map((label) => {
    const rows = xTrain.filter((_, index) => yTrain[index] === label);
    return Array.from({ length: xTrain[0].length }, (_, dim) => mean(rows.map((row) => row[dim])));
  });
  const correlation = centroids.map((left, row) => centroids.map((right, column) => {
    if (row === column) return 1;
    const leftMean = mean(left); const rightMean = mean(right);
    let numerator = 0; let leftSum = 0; let rightSum = 0;
    for (let dim = 0; dim < left.length; dim += 1) { const a = left[dim] - leftMean; const b = right[dim] - rightMean; numerator += a * b; leftSum += a * a; rightSum += b * b; }
    return leftSum && rightSum ? numerator / Math.sqrt(leftSum * rightSum) : 0;
  }));
  return { labels, matrix: correlation };
}

function analyzeScript(script, examples, seed, onProgress) {
  const supportByKey = new Map();
  for (const example of examples) supportByKey.set(example.key, (supportByKey.get(example.key) || 0) + 1);
  const support = [...supportByKey.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([key, count]) => ({ key, count }));
  const dropped = support.filter(({ count }) => count === 1).map(({ key, count }) => ({ key, count, reason: "singleton" }));
  const warnings = support.filter(({ count }) => count >= 2 && count <= 4).map(({ key, count }) => ({ key, count, warning: "low_support" }));
  const modelled = examples.filter((example) => supportByKey.get(example.key) >= 2);
  const labels = [...new Set(modelled.map((example) => example.key))].sort(compareStrings);
  const common = { script, support, dropped, warnings, modelled_classes: labels, modeled_classes: labels, examples: examples.length, modeled_examples: modelled.length };
  if (labels.length < 2) return { status: "insufficient", ...common, reason: "requires_at_least_two_modelled_classes", split: null, metrics: null, correlation: { labels: [], matrix: [] } };
  const split = stratifiedSplit(modelled, `${seed}:${script}`);
  onProgress?.({ stage: "split", script, current: 1, total: 1, message: `Splitting ${script} classes` });
  const xTrain = split.train.map((example) => example.features); const xTest = split.test.map((example) => example.features);
  const yTrain = split.train.map((example) => example.key); const yTest = split.test.map((example) => example.key);
  const scaler = new StandardScaler().fit(xTrain); const standardizedTrain = scaler.transform(xTrain); const standardizedTest = scaler.transform(xTest);
  const model = new MultinomialLogisticRegression().fit(standardizedTrain, yTrain, (progress) => onProgress?.({ ...progress, script }));
  onProgress?.({ stage: "evaluate", script, current: 1, total: 1, message: `Evaluating ${script} model` });
  const probabilities = standardizedTest.map((row) => model.probabilities(row));
  const predictions = probabilities.map((row) => model.classes[row.reduce((best, value, index) => value > row[best] ? index : best, 0)]);
  const metrics = { model: "mfcc_logistic_regression", accuracy: accuracy(yTest, predictions), macro_f1: macroF1(yTest, predictions, labels), train_examples: yTrain.length, test_examples: yTest.length, modelled_examples: modelled.length, modelled_classes: labels.length };
  if (labels.length > 3) metrics.top3_accuracy = topK(yTest, probabilities, model.classes);
  return { status: "success", ...common, split: { strategy: "per_class_deterministic", seed: `${seed}:${script}`, train_examples: yTrain.length, test_examples: yTest.length, classes: split.class_splits }, metrics, correlation: centroidCorrelation(standardizedTrain, yTrain, labels) };
}

function median(values) {
  if (!values.length) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function summarizeWindowGroup(examples, exclusions) {
  const durations = examples
    .map((example) => example.window_duration_ms)
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  const short = examples.filter((example) => example.short_window);
  const keys = (items) => [...new Set(items.map((item) => item.key).filter((key) => typeof key === "string"))].sort(compareStrings);
  return {
    examples: examples.length,
    min_duration_ms: durations.length ? durations[0] : null,
    median_duration_ms: median(durations),
    max_duration_ms: durations.length ? durations.at(-1) : null,
    short_examples: short.length,
    short_keys: keys(short),
    zero_window_exclusions: exclusions.length,
    zero_window_keys: keys(exclusions),
    affected_keys: keys([...short, ...exclusions]),
  };
}

export function summarizeWindowing(featureTakes) {
  const examples = featureTakes.flatMap((take) => Array.isArray(take?.examples) ? take.examples : []);
  const exclusions = featureTakes.flatMap((take) => Array.isArray(take?.windowing?.excluded) ? take.windowing.excluded : []);
  const scripts = Object.fromEntries(SCRIPTS.map((script) => [script, summarizeWindowGroup(
    examples.filter((example) => example.script_context === script),
    exclusions.filter((entry) => entry.script_context === script),
  )]));
  return {
    parameters: WINDOWING_PARAMETERS,
    total: summarizeWindowGroup(examples, exclusions),
    scripts,
  };
}

/** Analyze extracted take features. The returned value is JSON-serializable and never includes predictions. */
export function analyzeFeatureTakes(featureTakes, { analysisUnit = "pooled", singleTakeId = null, seed = null, onProgress = null } = {}) {
  const ordered = featureTakes.slice().sort((a, b) => compareStrings(`${a.take_hash}:${a.take_id}`, `${b.take_hash}:${b.take_id}`));
  const selected = analysisUnit === "single" ? ordered.filter((take, index) => (singleTakeId ? take.take_id === singleTakeId : index === 0)) : ordered;
  if (!selected.length) throw new Error("No take is available for the requested analysis unit");
  const take_ids = selected.map((take) => take.take_id); const take_hashes = selected.map((take) => take.take_hash);
  const runSeed = seed || `${BASELINE_VERSION}:${analysisUnit}:${take_ids.join(",")}:${take_hashes.join(",")}`;
  const scripts = Object.fromEntries(SCRIPTS.map((script) => [script, analyzeScript(script, selected.flatMap((take) => take.examples.filter((example) => example.script_context === script)), runSeed, onProgress)]));
  const statuses = Object.values(scripts).map((result) => result.status);
  return {
    baseline_version: BASELINE_VERSION,
    analysis_unit: analysisUnit,
    take_ids,
    take_hashes,
    status: statuses.includes("success") ? "success" : "insufficient",
    windowing: summarizeWindowing(selected),
    scripts,
  };
}

/** Extract then analyze decoded takes. Cache entries are safe to persist by the caller. */
export function runBrowserBaseline(takes, options = {}) {
  if (!Array.isArray(takes) || !takes.length) throw new Error("At least one decoded take is required");
  const featureTakes = takes.map((take, index) => {
    options.onProgress?.({ stage: "take", take_id: takeIdentity(take, index).id, current: index + 1, total: takes.length, message: `Preparing take ${index + 1}/${takes.length}` });
    return extractTakeFeatures(take, { takeIndex: index, cache: options.cache, onProgress: options.onProgress });
  });
  return analyzeFeatureTakes(featureTakes, options);
}
