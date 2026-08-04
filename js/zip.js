import { ARCHIVE_VERSION, schemaFiles } from "./schema.js";
import { decodeWav, sha256Hex } from "./wav.js";

function zipLibrary() {
  if (!globalThis.JSZip) throw new Error("The bundled JSZip runtime is unavailable.");
  return globalThis.JSZip;
}

function safeId(id) {
  if (!id || id === "." || id === ".." || /[\\/]/.test(id)) throw new Error("Archive records require a non-empty ID without a path separator.");
  return id;
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function jsonl(events = []) {
  return events.map((event) => JSON.stringify(event)).join("\n") + (events.length ? "\n" : "");
}

function withoutBinary(record) {
  if (!record || typeof record !== "object") return record;
  const { audio, audioBlob, pcm, blob, data, deviceId, deviceLabel, ...metadata } = record;
  return metadata;
}

function audioForTake(take) {
  const audio = take.audioBlob || take.audio;
  if (!(audio instanceof Blob)) throw new Error(`Take ${take.id} has no WAV Blob.`);
  return audio;
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function correlationCsv(correlation = {}) {
  const labels = Array.isArray(correlation.labels) ? correlation.labels : [];
  const matrix = Array.isArray(correlation.matrix) ? correlation.matrix : [];
  return [["label", ...labels], ...labels.map((label, row) => [label, ...(matrix[row] || [])])]
    .map((row) => row.map(csvCell).join(","))
    .join("\n") + "\n";
}

/** Build a versioned, portable final dataset archive from selected takes and analyses. */
export async function buildFinalArchive({ project = {}, takes = [], analyses = [], includeSchemas = true } = {}) {
  const JSZip = zipLibrary();
  const zip = new JSZip();
  const manifest = {
    archiveVersion: ARCHIVE_VERSION,
    kind: "typing-audio-final",
    createdAt: new Date().toISOString(),
    project: withoutBinary(project),
    takes: [],
    analyses: [],
  };

  for (const take of takes) {
    const id = safeId(take.id);
    const audio = audioForTake(take);
    const takePath = `takes/${id}`;
    const audioSha256 = take.audioSha256 || await sha256Hex(audio);
    const { events, prompt, promptCompleted, ...takeRecord } = withoutBinary(take);
    const promptPath = take.prompt != null && String(take.prompt).length ? `${takePath}/prompt.txt` : null;
    const metadata = {
      ...takeRecord,
      id,
      channels: 1,
      sampleFormat: "float32",
      audioSha256,
      audioPath: `${takePath}/audio.wav`,
      eventsPath: `${takePath}/events.jsonl`,
      ...(promptPath ? { promptPath } : {}),
    };
    zip.file(`${takePath}/take.json`, json(metadata));
    zip.file(`${takePath}/audio.wav`, await audio.arrayBuffer(), { binary: true });
    zip.file(`${takePath}/events.jsonl`, jsonl(events || []));
    if (take.prompt != null && String(take.prompt).length) zip.file(`${takePath}/prompt.txt`, String(take.prompt));
    manifest.takes.push({ id, path: takePath, audioSha256, frames: take.frames ?? null, ...(promptPath ? { promptPath } : {}) });
  }

  for (const analysis of analyses) {
    const id = safeId(analysis.id);
    const path = `analyses/${id}`;
    const { scripts = {}, ...analysisRecord } = withoutBinary(analysis);
    const takeIds = analysis.take_ids || analysis.takeIds || (analysis.takeId ? [analysis.takeId] : []);
    const metadata = { ...analysisRecord, id, take_ids: takeIds, scripts: {} };
    for (const [script, result] of Object.entries(scripts)) {
      const scriptId = safeId(script);
      metadata.scripts[scriptId] = {
        ...result,
        metricsPath: `${path}/metrics.${scriptId}.json`,
        correlationPath: `${path}/correlation.${scriptId}.csv`,
      };
      delete metadata.scripts[scriptId].metrics;
      delete metadata.scripts[scriptId].correlation;
      zip.file(`${path}/metrics.${scriptId}.json`, json(result.metrics ?? null));
      zip.file(`${path}/correlation.${scriptId}.csv`, correlationCsv(result.correlation));
    }
    zip.file(`${path}/analysis.json`, json(metadata));
    manifest.analyses.push({ id, take_ids: takeIds, path });
  }

  zip.file("manifest.json", json(manifest));
  if (includeSchemas) for (const schema of schemaFiles()) zip.file(`schemas/${schema.name}`, schema.text);
  return zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 6 } });
}

async function externalizeBlobs(value, zip, path = "backup/blobs", counter = { value: 0 }) {
  if (value instanceof Blob) {
    const filename = `${path}/${String(counter.value++).padStart(8, "0")}.bin`;
    zip.file(filename, await value.arrayBuffer(), { binary: true });
    return { $blob: filename, type: value.type, size: value.size };
  }
  if (Array.isArray(value)) return Promise.all(value.map((entry) => externalizeBlobs(entry, zip, path, counter)));
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, entry] of Object.entries(value)) result[key] = await externalizeBlobs(entry, zip, path, counter);
    return result;
  }
  return value;
}

async function hydrateBlobs(value, zip) {
  if (Array.isArray(value)) return Promise.all(value.map((entry) => hydrateBlobs(entry, zip)));
  if (value?.$blob) {
    const file = zip.file(value.$blob);
    if (!file) throw new Error(`Backup is missing binary payload ${value.$blob}.`);
    return new Blob([await file.async("arraybuffer")], { type: value.type || "application/octet-stream" });
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, entry] of Object.entries(value)) result[key] = await hydrateBlobs(entry, zip);
    return result;
  }
  return value;
}

/** Export every project record, recovery chunk, preference, and selection to a mergeable backup ZIP. */
export async function buildProjectBackupArchive({ store, projectId, includeSchemas = true } = {}) {
  if (!store?.exportProjectSnapshot) throw new Error("A ProjectStore is required for backups.");
  const snapshot = await store.exportProjectSnapshot(projectId);
  const JSZip = zipLibrary();
  const zip = new JSZip();
  const records = await externalizeBlobs(snapshot, zip);
  const manifest = {
    archiveVersion: ARCHIVE_VERSION,
    kind: "typing-audio-backup",
    createdAt: new Date().toISOString(),
    project: withoutBinary(snapshot.project),
    takes: snapshot.takes.map((take) => ({ id: take.id })),
    analyses: snapshot.analyses.map((analysis) => ({ id: analysis.id, take_ids: analysis.take_ids || analysis.takeIds || [] })),
  };
  zip.file("manifest.json", json(manifest));
  zip.file("backup/records.json", json(records));
  if (includeSchemas) for (const schema of schemaFiles()) zip.file(`schemas/${schema.name}`, schema.text);
  return zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 6 } });
}

/** Import a backup archive and merge records by stable ID and `updatedAt`. */
export async function importProjectBackupArchive({ store, archive } = {}) {
  if (!store?.importProjectSnapshot) throw new Error("A ProjectStore is required for backup import.");
  const JSZip = zipLibrary();
  const zip = await JSZip.loadAsync(archive);
  const manifestFile = zip.file("manifest.json");
  const recordsFile = zip.file("backup/records.json");
  if (!manifestFile || !recordsFile) throw new Error("This is not a typing-audio project backup.");
  const manifest = JSON.parse(await manifestFile.async("string"));
  if (manifest.kind !== "typing-audio-backup" || manifest.archiveVersion !== ARCHIVE_VERSION) {
    throw new Error("Unsupported project backup version.");
  }
  const snapshot = await hydrateBlobs(JSON.parse(await recordsFile.async("string")), zip);
  for (const take of snapshot.takes || []) {
    const audio = take.audioBlob || take.audio;
    if (!(audio instanceof Blob)) throw new Error(`Backup take ${take.id} has no WAV audio.`);
    if (take.audioSha256 && await sha256Hex(audio) !== take.audioSha256) {
      throw new Error(`Backup take ${take.id} failed its audio integrity check.`);
    }
    const decoded = decodeWav(await audio.arrayBuffer());
    if (decoded.channels !== 1 || decoded.sampleRate !== take.sampleRate || decoded.frames !== take.frames) {
      throw new Error(`Backup take ${take.id} has inconsistent audio metadata.`);
    }
  }
  return store.importProjectSnapshot(snapshot);
}
