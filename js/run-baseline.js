/** Main-thread worker runner for the deterministic browser baseline. */

function abortError(message = "Baseline job cancelled") {
  return new DOMException(message, "AbortError");
}

function transferableAudio(takes) {
  const seen = new Set();
  const buffers = [];
  for (const take of takes || []) {
    for (const key of ["mono", "audio"]) {
      const value = take?.[key];
      if (value instanceof Float32Array && !seen.has(value.buffer)) {
        seen.add(value.buffer);
        buffers.push(value.buffer);
      }
    }
    for (const channel of take?.channelBuffers || []) {
      if (channel instanceof Float32Array && !seen.has(channel.buffer)) {
        seen.add(channel.buffer);
        buffers.push(channel.buffer);
      }
    }
  }
  return buffers;
}

/**
 * Run one worker per job so cancelling a run releases audio memory immediately.
 * @param {{takes?: object[], featureTakes?: object[], analysisUnit?: "single"|"pooled", singleTakeId?: string, seed?: string}} payload
 * @param {{onProgress?: Function, signal?: AbortSignal}} options
 */
export function runBaselineInWorker(payload, { onProgress, signal } = {}) {
  const worker = new Worker(new URL("./baseline-worker.js", import.meta.url), { type: "module" });
  const jobId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let settled = false;
  let rejectPromise;

  const cleanup = () => {
    worker.removeEventListener("message", handleMessage);
    worker.removeEventListener("error", handleError);
    signal?.removeEventListener("abort", cancel);
    worker.terminate();
  };
  const cancel = () => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectPromise?.(abortError());
  };
  const handleMessage = (event) => {
    const message = event.data;
    if (!message || message.jobId !== jobId || settled) return;
    if (message.type === "progress") { onProgress?.(message); return; }
    settled = true;
    cleanup();
    if (message.type === "result") {
      resolvePromise(message);
    } else {
      rejectPromise(abortError(message.message));
    }
  };
  const handleError = (error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectPromise(error?.error || new Error(error?.message || "Baseline worker failed"));
  };
  let resolvePromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
    worker.addEventListener("message", handleMessage);
    worker.addEventListener("error", handleError);
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener("abort", cancel, { once: true });
    const transfer = transferableAudio(payload.takes);
    worker.postMessage({ type: "run", jobId, ...payload }, transfer);
  });
  promise.cancel = cancel;
  return promise;
}
