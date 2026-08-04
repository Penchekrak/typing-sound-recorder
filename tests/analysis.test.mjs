import test from "node:test";
import assert from "node:assert/strict";

import {
  BASELINE_VERSION,
  WINDOWING_PARAMETERS,
  adaptiveEventWindows,
  analyzeFeatureTakes,
  extractTakeFeatures,
  featureExtractionCacheKey,
  stratifiedSplit,
} from "../js/audio-ml.js";

function example(key, index, script = "en") {
  const direction = key === "a" ? -1 : 1;
  return {
    take_id: "take_one",
    take_hash: "hash_one",
    event_index: index,
    sample_index: index * 100,
    key,
    script_context: script,
    features: [direction + index * 0.01, direction * 0.5, index % 2, 1],
  };
}

function keyEvent(sampleIndex, key, { script = "en", accepted = true } = {}) {
  return {
    sample_index: sampleIndex,
    normalized_key: key,
    key,
    script_context: script,
    accepted,
  };
}

test("adaptive windows use capped midpoint boundaries without sharing samples", () => {
  const events = [keyEvent(100, "a"), keyEvent(200, "b"), keyEvent(300, "c")];
  const windows = adaptiveEventWindows(events, { audioFrames: 500, sampleRate: 1000 });
  assert.deepEqual(windows.map(({ start, end }) => [start, end]), [[70, 150], [170, 250], [270, 470]]);
  for (let index = 1; index < windows.length; index += 1) assert.ok(windows[index - 1].end <= windows[index].start);
  assert.equal(windows[0].duration_ms, 80);
  assert.equal(windows[0].short_window, false);
});

test("an isolated event uses the audio edge and pre/post caps", () => {
  const [window] = adaptiveEventWindows([keyEvent(100, "a")], { audioFrames: 500, sampleRate: 1000 });
  assert.deepEqual([window.start, window.end], [70, 270]);
  assert.equal(window.duration_ms, 200);
  assert.equal(window.short_window, false);
});

test("adaptive windows include short positive cells and handle audio edges", () => {
  const dense = adaptiveEventWindows(
    [keyEvent(10, "a"), keyEvent(20, "b"), keyEvent(30, "c")],
    { audioFrames: 100, sampleRate: 1000 },
  );
  assert.deepEqual(dense.map(({ start, end }) => [start, end]), [[0, 15], [15, 25], [25, 100]]);
  assert.equal(dense[1].valid, true);
  assert.equal(dense[1].short_window, true);
});

test("duplicate timestamps are excluded as ambiguous zero-length windows", () => {
  const windows = adaptiveEventWindows(
    [keyEvent(100, "a"), keyEvent(100, "b"), keyEvent(250, "c")],
    { audioFrames: 500, sampleRate: 1000 },
  );
  assert.deepEqual(windows.slice(0, 2).map(({ valid, reason }) => [valid, reason]), [
    [false, "duplicate_timestamp"],
    [false, "duplicate_timestamp"],
  ]);
  assert.equal(windows[2].valid, true);
});

test("feature extraction uses ineligible events as boundaries and emits 40 MFCC features", () => {
  const sampleRate = 22050;
  const events = [
    keyEvent(2205, "a"),
    keyEvent(3308, "x", { accepted: false }),
    keyEvent(4410, "b"),
  ];
  const featureTake = extractTakeFeatures({
    id: "adaptive",
    hash: "hash-adaptive",
    sampleRate,
    mono: Float32Array.from({ length: 8000 }, (_, index) => Math.sin(index / 17) * 0.01),
    events,
  });
  assert.equal(featureTake.examples.length, 2);
  assert.equal(featureTake.examples[0].features.length, 40);
  assert.equal(featureTake.examples[0].window_end_sample, 2756);
  assert.equal(featureTake.examples[1].window_start_sample, 3859);
  assert.equal(featureTake.windowing.eligible_events, 2);
});

test("adaptive baseline version invalidates feature cache keys", () => {
  assert.equal(BASELINE_VERSION, "browser-mfcc-logreg-v3-adaptive");
  assert.equal(featureExtractionCacheKey({ id: "take", hash: "audio" }), `${BASELINE_VERSION}:take:audio`);
});

test("stratified split keeps training support and uses the specified test count", () => {
  const examples = [
    ...Array.from({ length: 2 }, (_, index) => example("a", index)),
    ...Array.from({ length: 6 }, (_, index) => example("b", index + 10)),
  ];
  const split = stratifiedSplit(examples, "fixture");
  assert.deepEqual(split.class_splits, [
    { key: "a", total: 2, train: 1, test: 1 },
    { key: "b", total: 6, train: 5, test: 1 },
  ]);
});

test("baseline separates scripts, drops singletons, and never exposes predictions", () => {
  const featureTake = {
    cache_key: "fixture",
    take_id: "take_one",
    take_hash: "hash_one",
    examples: [
      ...Array.from({ length: 5 }, (_, index) => example("a", index)),
      ...Array.from({ length: 5 }, (_, index) => example("b", index + 10)),
      example("x", 30),
      ...Array.from({ length: 3 }, (_, index) => example("ф", index + 40, "ru")),
      ...Array.from({ length: 3 }, (_, index) => example("ы", index + 50, "ru")),
    ],
  };
  const first = analyzeFeatureTakes([featureTake], { analysisUnit: "single" });
  const second = analyzeFeatureTakes([featureTake], { analysisUnit: "single" });
  assert.deepEqual(first, second);
  assert.equal(first.scripts.en.status, "success");
  assert.deepEqual(first.scripts.en.dropped, [{ key: "x", count: 1, reason: "singleton" }]);
  assert.equal(first.scripts.en.correlation.labels.length, 2);
  assert.equal(first.scripts.en.metrics.top3_accuracy, undefined);
  assert.equal(JSON.stringify(first).includes("prediction"), false);
  assert.equal(first.scripts.ru.status, "success");
  assert.equal(first.baseline_version, BASELINE_VERSION);
  assert.deepEqual(first.windowing.parameters, WINDOWING_PARAMETERS);
  assert.equal(first.windowing.total.examples, featureTake.examples.length);
});

test("analysis exports short-window and zero-window diagnostics by script", () => {
  const featureTake = {
    take_id: "window-summary",
    take_hash: "hash-summary",
    examples: [
      { ...example("a", 0), window_duration_ms: 35, short_window: true },
      { ...example("a", 1), window_duration_ms: 120, short_window: false },
      { ...example("b", 2), window_duration_ms: 80, short_window: false },
      { ...example("b", 3), window_duration_ms: 100, short_window: false },
    ],
    windowing: {
      excluded: [{ key: "c", script_context: "en", reason: "duplicate_timestamp" }],
    },
  };
  const analysis = analyzeFeatureTakes([featureTake]);
  assert.equal(analysis.windowing.scripts.en.min_duration_ms, 35);
  assert.equal(analysis.windowing.scripts.en.median_duration_ms, 90);
  assert.equal(analysis.windowing.scripts.en.max_duration_ms, 120);
  assert.equal(analysis.windowing.scripts.en.short_examples, 1);
  assert.deepEqual(analysis.windowing.scripts.en.affected_keys, ["a", "c"]);
  assert.equal(analysis.windowing.scripts.en.zero_window_exclusions, 1);
});
