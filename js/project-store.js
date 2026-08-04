import { PROJECT_STORE_VERSION } from "./schema.js";

export const DEFAULT_PROJECT_DB = "typing-audio-projects";
const STORE_NAMES = ["projects", "takes", "drafts", "draftChunks", "analyses", "featureCaches", "preferences", "selections"];

function requestAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
  });
}

function transactionAsPromise(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted."));
    transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed."));
  });
}

function now() {
  return new Date().toISOString();
}

function withTimestamp(record) {
  return { ...record, updatedAt: record.updatedAt || now() };
}

function shouldReplace(existing, incoming) {
  return !existing || String(incoming.updatedAt || "") >= String(existing.updatedAt || "");
}

function queryAll(source, query = null) {
  return requestAsPromise(source.getAll(query));
}

/** Generate an opaque, stable ID suitable for project, take, draft, and analysis records. */
export function createStableId(prefix = "id") {
  if (crypto.randomUUID) return `${prefix}_${crypto.randomUUID()}`;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${prefix}_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Hash structured metadata deterministically. Do not pass raw PCM here; hash its Blob separately. */
export async function stableJsonHash(value) {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function requestPersistentStorage() {
  if (!navigator.storage?.persist) return { supported: false, persisted: false };
  return { supported: true, persisted: await navigator.storage.persist() };
}

export async function getStorageQuota() {
  if (!navigator.storage?.estimate) return { supported: false, usage: null, quota: null, remaining: null };
  const { usage = 0, quota = 0 } = await navigator.storage.estimate();
  return { supported: true, usage, quota, remaining: Math.max(0, quota - usage) };
}

/** Native IndexedDB persistence for the complete local project model. */
export class ProjectStore {
  static async open({ dbName = DEFAULT_PROJECT_DB } = {}) {
    if (!globalThis.indexedDB) throw new Error("IndexedDB is not available in this browser.");
    const request = indexedDB.open(dbName, PROJECT_STORE_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("projects")) db.createObjectStore("projects", { keyPath: "id" });
      if (!db.objectStoreNames.contains("takes")) {
        const store = db.createObjectStore("takes", { keyPath: "id" });
        store.createIndex("projectId", "projectId");
      }
      if (!db.objectStoreNames.contains("drafts")) {
        const store = db.createObjectStore("drafts", { keyPath: "id" });
        store.createIndex("projectId", "projectId");
      }
      if (!db.objectStoreNames.contains("draftChunks")) {
        const store = db.createObjectStore("draftChunks", { keyPath: ["draftId", "index"] });
        store.createIndex("draftId", "draftId");
      }
      const analysisStore = db.objectStoreNames.contains("analyses")
        ? request.transaction.objectStore("analyses")
        : db.createObjectStore("analyses", { keyPath: "id" });
      if (!analysisStore.indexNames.contains("projectId")) analysisStore.createIndex("projectId", "projectId");
      if (!analysisStore.indexNames.contains("takeId")) analysisStore.createIndex("takeId", "takeId");
      if (!analysisStore.indexNames.contains("takeIds")) analysisStore.createIndex("takeIds", "takeIds", { multiEntry: true });
      if (!db.objectStoreNames.contains("featureCaches")) {
        const store = db.createObjectStore("featureCaches", { keyPath: "id" });
        store.createIndex("takeId", "takeId");
      }
      if (!db.objectStoreNames.contains("preferences")) db.createObjectStore("preferences", { keyPath: "id" });
      if (!db.objectStoreNames.contains("selections")) db.createObjectStore("selections", { keyPath: "id" });
    };
    return new ProjectStore(await requestAsPromise(request));
  }

  constructor(db) {
    this.db = db;
  }

  close() {
    this.db.close();
  }

  async putProject(project) {
    if (!project?.id) throw new Error("A project needs a stable id.");
    await this.#put("projects", withTimestamp(project));
  }

  getProject(id) { return this.#get("projects", id); }
  listProjects() { return this.#all("projects"); }

  async putTake(take) {
    if (!take?.id || !take.projectId) throw new Error("A take needs id and projectId.");
    if (take.channels != null && take.channels !== 1) throw new Error("Only mono takes can be stored.");
    await this.#put("takes", withTimestamp({ ...take, channels: 1 }));
  }

  getTake(id) { return this.#get("takes", id); }
  listTakes(projectId) { return this.#byIndex("takes", "projectId", projectId); }

  async putDraft(draft) {
    if (!draft?.id || !draft.projectId) throw new Error("A draft needs id and projectId.");
    await this.#put("drafts", withTimestamp(draft));
  }

  getDraft(id) { return this.#get("drafts", id); }
  listDrafts(projectId) { return this.#byIndex("drafts", "projectId", projectId); }
  listDraftChunks(draftId) { return this.#byIndex("draftChunks", "draftId", draftId); }

  async deleteDraftCascade(draftId) {
    const chunks = await this.listDraftChunks(draftId);
    const tx = this.db.transaction(["drafts", "draftChunks"], "readwrite");
    tx.objectStore("drafts").delete(draftId);
    chunks.forEach((chunk) => tx.objectStore("draftChunks").delete([chunk.draftId, chunk.index]));
    await transactionAsPromise(tx);
  }

  async putAnalysis(analysis) {
    if (!analysis?.id) throw new Error("An analysis needs a stable id.");
    const takeIds = analysis.takeIds || analysis.take_ids || (analysis.takeId ? [analysis.takeId] : []);
    await this.#put("analyses", withTimestamp({ ...analysis, takeIds: [...new Set(takeIds)] }));
  }

  getAnalysis(id) { return this.#get("analyses", id); }
  async listAnalysesForTake(takeId) {
    const [pooled, legacy] = await Promise.all([
      this.#byIndex("analyses", "takeIds", takeId), this.#byIndex("analyses", "takeId", takeId),
    ]);
    return [...new Map([...pooled, ...legacy].map((analysis) => [analysis.id, analysis])).values()];
  }
  listAnalyses(projectId) { return this.#byIndex("analyses", "projectId", projectId); }

  async putFeatureCache(cache) {
    if (!cache?.id || !cache.takeId) throw new Error("A feature cache needs id and takeId.");
    await this.#put("featureCaches", withTimestamp(cache));
  }

  getFeatureCache(id) { return this.#get("featureCaches", id); }
  listFeatureCaches(takeId) { return this.#byIndex("featureCaches", "takeId", takeId); }

  async setPreference(id, value, projectId = null) {
    await this.#put("preferences", { id, projectId, value, updatedAt: now() });
  }
  async getPreference(id, fallback = null) { return (await this.#get("preferences", id))?.value ?? fallback; }
  async setSelection(id, value, projectId = null) {
    await this.#put("selections", { id, projectId, value, updatedAt: now() });
  }
  async getSelection(id, fallback = null) { return (await this.#get("selections", id))?.value ?? fallback; }

  /** Remove a take plus its analyses, feature caches, and any related drafts/chunks. */
  async deleteTakeCascade(takeId) {
    const take = await this.getTake(takeId);
    if (!take) return false;
    const [analyses, caches, drafts] = await Promise.all([
      this.listAnalysesForTake(takeId),
      this.listFeatureCaches(takeId),
      this.#all("drafts"),
    ]);
    const relatedDrafts = drafts.filter((draft) => draft.takeId === takeId);
    const relatedChunkLists = await Promise.all(relatedDrafts.map((draft) => this.listDraftChunks(draft.id)));
    const tx = this.db.transaction(["takes", "analyses", "featureCaches", "drafts", "draftChunks"], "readwrite");
    tx.objectStore("takes").delete(takeId);
    analyses.forEach((record) => tx.objectStore("analyses").delete(record.id));
    caches.forEach((record) => tx.objectStore("featureCaches").delete(record.id));
    for (let draftIndex = 0; draftIndex < relatedDrafts.length; draftIndex += 1) {
      const draft = relatedDrafts[draftIndex];
      tx.objectStore("drafts").delete(draft.id);
      for (const chunk of relatedChunkLists[draftIndex]) tx.objectStore("draftChunks").delete([chunk.draftId, chunk.index]);
    }
    await transactionAsPromise(tx);
    return true;
  }

  async deleteProjectCascade(projectId) {
    const takes = await this.listTakes(projectId);
    for (const take of takes) await this.deleteTakeCascade(take.id);
    const [drafts, analyses] = await Promise.all([this.listDrafts(projectId), this.listAnalyses(projectId)]);
    const [draftChunkLists, preferences, selections] = await Promise.all([
      Promise.all(drafts.map((draft) => this.listDraftChunks(draft.id))), this.#all("preferences"), this.#all("selections"),
    ]);
    const tx = this.db.transaction(["projects", "drafts", "draftChunks", "analyses", "preferences", "selections"], "readwrite");
    tx.objectStore("projects").delete(projectId);
    analyses.forEach((analysis) => tx.objectStore("analyses").delete(analysis.id));
    for (let draftIndex = 0; draftIndex < drafts.length; draftIndex += 1) {
      const draft = drafts[draftIndex];
      tx.objectStore("drafts").delete(draft.id);
      for (const chunk of draftChunkLists[draftIndex]) tx.objectStore("draftChunks").delete([chunk.draftId, chunk.index]);
    }
    for (const name of ["preferences", "selections"]) {
      const records = name === "preferences" ? preferences : selections;
      for (const record of records) if (record.projectId === projectId) tx.objectStore(name).delete(record.id);
    }
    await transactionAsPromise(tx);
  }

  /** Snapshot includes all recovery/history/state records for backup serialization. */
  async exportProjectSnapshot(projectId) {
    const [project, takes, drafts, analyses, preferences, selections] = await Promise.all([
      this.getProject(projectId), this.listTakes(projectId), this.listDrafts(projectId), this.listAnalyses(projectId), this.#all("preferences"), this.#all("selections"),
    ]);
    if (!project) throw new Error(`Project ${projectId} was not found.`);
    const [draftChunkLists, cacheLists] = await Promise.all([
      Promise.all(drafts.map((draft) => this.listDraftChunks(draft.id))),
      Promise.all(takes.map((take) => this.listFeatureCaches(take.id))),
    ]);
    return {
      project,
      takes,
      drafts,
      draftChunks: draftChunkLists.flat(),
      analyses,
      featureCaches: cacheLists.flat(),
      preferences: preferences.filter((record) => !record.projectId || record.projectId === projectId),
      selections: selections.filter((record) => !record.projectId || record.projectId === projectId),
    };
  }

  /** Merge backup records by their stable IDs, retaining the most recently updated record. */
  async importProjectSnapshot(snapshot) {
    const counts = Object.fromEntries(STORE_NAMES.map((name) => [name, 0]));
    const recordsByStore = {
      projects: snapshot.project ? [snapshot.project] : [], takes: snapshot.takes || [], drafts: snapshot.drafts || [],
      draftChunks: snapshot.draftChunks || [], analyses: snapshot.analyses || [], featureCaches: snapshot.featureCaches || [],
      preferences: snapshot.preferences || [], selections: snapshot.selections || [],
    };
    for (const name of STORE_NAMES) {
      for (const incoming of recordsByStore[name]) {
        const key = name === "draftChunks" ? [incoming.draftId, incoming.index] : incoming.id;
        const existing = await this.#get(name, key);
        if (shouldReplace(existing, incoming)) {
          await this.#put(name, incoming);
          counts[name] += 1;
        }
      }
    }
    return counts;
  }

  /** Store a batch of independently recoverable draft PCM chunks in one transaction. */
  async checkpointDraft(draft, chunks) {
    if (!draft?.id || !draft.projectId) throw new Error("A draft needs id and projectId.");
    const tx = this.db.transaction(["drafts", "draftChunks"], "readwrite");
    tx.objectStore("drafts").put(withTimestamp(draft));
    for (const chunk of chunks) tx.objectStore("draftChunks").put(chunk);
    await transactionAsPromise(tx);
  }

  #get(name, key) {
    return requestAsPromise(this.db.transaction(name).objectStore(name).get(key));
  }
  #all(name) {
    return queryAll(this.db.transaction(name).objectStore(name));
  }
  #byIndex(name, indexName, value) {
    return queryAll(this.db.transaction(name).objectStore(name).index(indexName), value);
  }
  async #put(name, record) {
    const tx = this.db.transaction(name, "readwrite");
    tx.objectStore(name).put(record);
    await transactionAsPromise(tx);
  }
}

/**
 * Buffers AudioWorklet PCM into compact IndexedDB transactions. Persistence
 * errors reject `flush`, but never discard the caller's in-memory PCM.
 */
export function createDraftCheckpointWriter(store, { draftId = createStableId("draft"), projectId, batchSize = 16, flushMs = 1500, draft = {} } = {}) {
  if (!projectId) throw new Error("A checkpoint writer needs projectId.");
  let nextIndex = 0;
  let pending = [];
  let timer = null;
  let flushing = null;
  let latest = { id: draftId, projectId, status: "recording", ...draft };

  const schedule = () => {
    if (!timer) timer = setTimeout(() => { void api.flush().catch(reportError); }, flushMs);
  };
  const reportError = (error) => {
    api.lastError = error;
    api.onError?.(error);
  };
  const api = {
    draftId,
    lastError: null,
    onError: null,
    append(samples, progress = {}) {
      const copy = samples.slice();
      pending.push({ draftId, index: nextIndex++, startSample: progress.sampleIndex - copy.length, frames: copy.length, pcm: new Blob([copy.buffer], { type: "application/x-float32" }), updatedAt: now() });
      if (pending.length >= batchSize) void api.flush().catch(reportError); else schedule();
    },
    update(metadata) { latest = { ...latest, ...metadata }; schedule(); },
    async flush(metadata = {}) {
      latest = { ...latest, ...metadata };
      if (timer) { clearTimeout(timer); timer = null; }
      if (flushing) {
        await flushing;
        if (!pending.length && !metadata.final && !Object.keys(metadata).length) return;
      }
      const batch = pending;
      pending = [];
      if (!batch.length && !metadata.final && !Object.keys(metadata).length) return;
      flushing = store.checkpointDraft({ ...latest, nextChunkIndex: nextIndex }, batch);
      try {
        await flushing;
      } catch (error) {
        pending = [...batch, ...pending];
        throw error;
      } finally {
        flushing = null;
      }
      if (pending.length) await api.flush();
    },
    async discard() {
      if (timer) clearTimeout(timer);
      pending = [];
      latest = { ...latest, status: "discarded" };
      await api.flush({ status: "discarded" });
    },
  };
  return api;
}
