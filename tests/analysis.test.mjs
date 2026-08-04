import test from "node:test";
import assert from "node:assert/strict";

import { analyzeFeatureTakes, stratifiedSplit } from "../js/audio-ml.js";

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
});
