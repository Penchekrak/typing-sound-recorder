import test from "node:test";
import assert from "node:assert/strict";

import { createDraftCheckpointWriter } from "../js/project-store.js";

test("failed draft checkpoints retain PCM for the next flush", async () => {
  const writes = [];
  let attempts = 0;
  const store = {
    async checkpointDraft(draft, chunks) {
      attempts += 1;
      if (attempts === 1) throw new Error("quota");
      writes.push({ draft, chunks });
    },
  };
  const writer = createDraftCheckpointWriter(store, {
    draftId: "draft_one", projectId: "project_one", flushMs: 60_000,
  });
  writer.append(new Float32Array([0.1, -0.1]), { sampleIndex: 2 });
  await assert.rejects(writer.flush({ status: "paused" }), /quota/);
  await writer.flush({ status: "paused" });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].chunks.length, 1);
  assert.equal(writes[0].chunks[0].frames, 2);
});

test("metadata-only draft checkpoints are persisted", async () => {
  const writes = [];
  const writer = createDraftCheckpointWriter({
    async checkpointDraft(draft, chunks) { writes.push({ draft, chunks }); },
  }, { draftId: "draft_two", projectId: "project_one", flushMs: 60_000 });
  await writer.flush({ status: "paused", events: [] });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].draft.status, "paused");
  assert.deepEqual(writes[0].chunks, []);
});
