import {
  BASELINE_VERSION,
  analyzeFeatureTakes,
  extractTakeFeatures,
  summarizeWindowing,
} from "./audio-ml.js";

function progressPercent(progress) {
  const total = Math.max(progress.total || 1, 1);
  const fraction = Math.max(0, Math.min(1, progress.current / total));
  if (progress.stage === "take") return Math.round(fraction * 8);
  if (progress.stage === "features") return 8 + Math.round(fraction * 50);
  if (progress.stage === "split") return 60;
  if (progress.stage === "train") return 62 + Math.round(fraction * 32);
  if (progress.stage === "evaluate") return 96;
  if (progress.stage === "done") return 100;
  return Math.round(fraction * 100);
}

function failureAnalysis(data, error) {
  const takes = [
    ...(Array.isArray(data?.featureTakes) ? data.featureTakes : []),
    ...(Array.isArray(data?.takes) ? data.takes : []),
  ];
  const message = error?.message || String(error);
  const failedScript = (script) => ({
    status: "failure",
    script,
    support: [],
    dropped: [],
    warnings: [],
    modelled_classes: [],
    modeled_classes: [],
    examples: 0,
    modeled_examples: 0,
    split: null,
    metrics: null,
    correlation: { labels: [], matrix: [] },
    error: message,
  });
  return {
    baseline_version: BASELINE_VERSION,
    analysis_unit: data?.analysisUnit || "pooled",
    take_ids: takes.map((take, index) => String(take.id ?? take.take_id ?? `take-${index + 1}`)),
    take_hashes: takes.map((take) => String(take.hash ?? take.take_hash ?? "")),
    status: "failure",
    error: message,
    windowing: summarizeWindowing([]),
    scripts: { ru: failedScript("ru"), en: failedScript("en") },
  };
}

self.onmessage = (event) => {
  const data = event.data || {};
  const { jobId } = data;
  if (data.type !== "run") return;

  try {
    const onProgress = (progress) => {
      self.postMessage({ type: "progress", jobId, ...progress, percent: progressPercent(progress) });
    };
    const extracted = (data.takes || []).map((take, index) => {
      onProgress({ stage: "take", take_id: String(take.id ?? take.take_id ?? `take-${index + 1}`), current: index + 1, total: data.takes.length, message: `Preparing take ${index + 1}/${data.takes.length}` });
      return extractTakeFeatures(take, { takeIndex: index, onProgress });
    });
    const featureTakes = [...(data.featureTakes || []), ...extracted];
    const analysis = analyzeFeatureTakes(featureTakes, { analysisUnit: data.analysisUnit, singleTakeId: data.singleTakeId, seed: data.seed, onProgress });
    self.postMessage({ type: "result", jobId, analysis, featureTakes: extracted });
  } catch (error) {
    self.postMessage({ type: "result", jobId, analysis: failureAnalysis(data, error), message: error?.message || String(error) });
  }
};
