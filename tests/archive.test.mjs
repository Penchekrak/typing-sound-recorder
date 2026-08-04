import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";

import { buildFinalArchive, buildProjectBackupArchive, importProjectBackupArchive } from "../js/zip.js";
import { encodeMonoFloat32Wav, sha256Hex } from "../js/wav.js";

async function installJsZipGlobal() {
  if (globalThis.JSZip) return;
  const source = await fs.readFile(new URL("../vendor/jszip.min.js", import.meta.url), "utf8");
  const sandbox = { global: null, self: null, window: null, setImmediate, Uint8Array, ArrayBuffer, Blob, Promise };
  sandbox.global = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox);
  globalThis.JSZip = sandbox.JSZip;
}

test("final archive contains only the new versioned take and analysis interfaces", async () => {
  await installJsZipGlobal();
  const audioBlob = encodeMonoFloat32Wav(new Float32Array([0, 0.25, -0.25]), 48000);
  const event = {
    event_id: "event_one", sample_index: 1, key: "A", normalized_key: "a", code: "KeyA", location: 0,
    modifiers: { shift: true, ctrl: false, alt: false, meta: false, caps_lock: false, alt_graph: false }, script_context: "en",
  };
  const analysis = {
    id: "analysis_one", analysis_unit: "single", take_ids: ["take_one"], take_hashes: ["hash"], status: "success",
    windowing: {
      parameters: { strategy: "capped_neighbor_midpoints", max_before_ms: 30, max_after_ms: 170 },
      total: { examples: 1, min_duration_ms: 75, median_duration_ms: 75, max_duration_ms: 75, short_examples: 1 },
    },
    scripts: {
      ru: { status: "insufficient", metrics: null, correlation: { labels: [], matrix: [] } },
      en: { status: "success", metrics: { accuracy: 0.5 }, correlation: { labels: ["a"], matrix: [[1]] } },
    },
  };
  const archive = await buildFinalArchive({
    project: { id: "project_one" },
    takes: [{
      id: "take_one", name: "Take", sampleRate: 48000, channels: 1, frames: 3, mode: "prompt", prompt: "a",
      promptCompleted: true,
      events: [event], audioBlob, deviceId: "secret-device", deviceLabel: "Secret microphone",
    }],
    analyses: [analysis],
  });
  const zip = await globalThis.JSZip.loadAsync(await archive.arrayBuffer());
  const names = Object.keys(zip.files);
  for (const required of [
    "manifest.json", "schemas/event.schema.json", "takes/take_one/take.json", "takes/take_one/audio.wav",
    "takes/take_one/events.jsonl", "takes/take_one/prompt.txt", "analyses/analysis_one/analysis.json",
    "analyses/analysis_one/metrics.en.json", "analyses/analysis_one/correlation.en.csv",
  ]) assert.ok(names.includes(required), required);
  assert.equal(names.some((name) => name.endsWith("typed.txt") || name.endsWith("capture.json")), false);
  const metadata = JSON.parse(await zip.file("takes/take_one/take.json").async("string"));
  assert.equal("deviceId" in metadata, false);
  assert.equal("deviceLabel" in metadata, false);
  assert.equal("promptCompleted" in metadata, false);
  assert.equal(metadata.promptPath, "takes/take_one/prompt.txt");
  const savedEvent = JSON.parse((await zip.file("takes/take_one/events.jsonl").async("string")).trim());
  assert.deepEqual(savedEvent, event);
  const savedAnalysis = JSON.parse(await zip.file("analyses/analysis_one/analysis.json").async("string"));
  assert.deepEqual(savedAnalysis.windowing, analysis.windowing);
});

test("project backup restores blobs and verifies WAV integrity", async () => {
  await installJsZipGlobal();
  const audioBlob = encodeMonoFloat32Wav(new Float32Array([0, 0.1, -0.1, 0]), 44100);
  const snapshot = {
    project: { id: "typing_sound_project", updatedAt: "2026-01-01T00:00:00.000Z" },
    takes: [{
      id: "take_backup", projectId: "typing_sound_project", sampleRate: 44100, channels: 1, frames: 4,
      audioBlob, audioSha256: await sha256Hex(audioBlob), updatedAt: "2026-01-01T00:00:00.000Z",
    }],
    drafts: [], draftChunks: [], analyses: [], featureCaches: [], preferences: [], selections: [],
  };
  const archive = await buildProjectBackupArchive({
    store: { exportProjectSnapshot: async () => snapshot }, projectId: snapshot.project.id,
  });
  let imported;
  const counts = await importProjectBackupArchive({
    store: { importProjectSnapshot: async (value) => { imported = value; return { takes: value.takes.length }; } },
    archive: await archive.arrayBuffer(),
  });
  assert.equal(counts.takes, 1);
  assert.ok(imported.takes[0].audioBlob instanceof Blob);
  assert.equal(imported.takes[0].audioBlob.type, "audio/wav");
});
