import { AudioCapture, listAudioInputDevices } from "./capture.js";
import { BASELINE_VERSION, featureExtractionCacheKey } from "./audio-ml.js";
import { KeyTracker, renderPromptMarkup } from "./keys.js";
import { SCRIPT_LABELS, guessScriptFromNavigator } from "./languages.js";
import {
  ProjectStore,
  createDraftCheckpointWriter,
  createStableId,
  getStorageQuota,
  requestPersistentStorage,
  stableJsonHash,
} from "./project-store.js";
import { runBaselineInWorker } from "./run-baseline.js";
import { decodeWav, encodeMonoFloat32Wav, sha256Hex } from "./wav.js";
import { renderResults } from "./viz.js";
import {
  buildFinalArchive,
  buildProjectBackupArchive,
  importProjectBackupArchive,
} from "./zip.js";

const PROJECT_ID = "typing_sound_project";
const SELECTION_ID = "selected_takes";
const THEME_ID = "theme";
const LARGE_RECORDING_BYTES = 100 * 1024 * 1024;

const byId = (id) => document.getElementById(id);
const ui = {
  tabs: [...document.querySelectorAll("[data-tab]")],
  panels: [...document.querySelectorAll("[data-tab-panel]")],
  openTabButtons: [...document.querySelectorAll("[data-open-tab]")],
  theme: byId("btn-theme"),
  micButton: byId("btn-mic-permission"),
  micState: byId("mic-permission-state"),
  micStatus: byId("mic-status"),
  audioInput: byId("audio-input-select"),
  level: byId("input-level"),
  levelBar: byId("input-level-bar"),
  levelValue: byId("input-level-value"),
  modeInputs: [...document.querySelectorAll('input[name="mode"]')],
  phraseFields: byId("phrase-input"),
  promptText: byId("prompt-text"),
  language: byId("language-select"),
  start: byId("btn-start"),
  pause: byId("btn-pause"),
  finish: byId("btn-finish"),
  currentDownload: byId("btn-download"),
  status: byId("status"),
  state: byId("stat-state"),
  indicator: byId("recording-indicator"),
  duration: byId("stat-duration"),
  keyCount: byId("stat-keys"),
  script: byId("stat-script"),
  size: byId("recording-size"),
  viewport: byId("recording-viewport"),
  modeLabel: byId("recording-mode-label"),
  promptProgress: byId("prompt-progress"),
  promptDisplay: byId("prompt-display"),
  typedDisplay: byId("typed-display"),
  liveWaveform: byId("live-waveform"),
  waveformState: byId("waveform-state"),
  currentTake: byId("current-take"),
  currentWaveform: byId("current-take-waveform"),
  currentPlayer: byId("current-take-player"),
  takeCount: byId("take-count"),
  storageUsage: byId("storage-usage"),
  selectAll: byId("btn-select-all-takes"),
  deleteTakes: byId("btn-delete-takes"),
  importBackup: byId("btn-import-backup"),
  importBackupInput: byId("input-import-backup"),
  backup: byId("btn-backup-project"),
  dataWarning: byId("data-warning"),
  takesEmpty: byId("takes-empty"),
  takeList: byId("take-list"),
  takeTemplate: byId("take-row-template"),
  analysisInputs: [...document.querySelectorAll('input[name="analysis-unit"]')],
  prepare: byId("btn-prepare-analysis"),
  analyze: byId("btn-analyze"),
  rerun: byId("btn-rerun"),
  exportResults: byId("btn-export-results"),
  cancelAnalysis: byId("btn-cancel-analysis"),
  analysisWarning: byId("analysis-warning"),
  progress: byId("baseline-progress"),
  progressBar: byId("baseline-progress-bar"),
  progressLabel: byId("baseline-progress-label"),
  runCount: byId("run-count"),
  runHistory: byId("run-history-list"),
  runHistoryEmpty: byId("run-history-empty"),
  resultsEmpty: byId("results-empty"),
  resultsContent: byId("results-content"),
  metricsCards: byId("metrics-cards"),
  metricsWarning: byId("metrics-warning"),
  metricsJson: byId("metrics-json"),
  analysisScope: byId("analysis-scope"),
  resultScripts: [...document.querySelectorAll('input[name="result-script"]')],
  correlationCanvas: byId("correlation-canvas"),
  correlationTooltip: byId("correlation-tooltip"),
  zoomOut: byId("btn-correlation-zoom-out"),
  zoomIn: byId("btn-correlation-zoom-in"),
  zoomReset: byId("btn-correlation-reset"),
  zoomValue: byId("correlation-zoom"),
};

let store;
let project;
let takes = [];
let analyses = [];
let selectedTakeIds = new Set();
let capture = new AudioCapture();
let draftWriter = null;
let currentDraft = null;
let sessionState = "idle";
let currentTakeId = null;
let activeAnalysisId = null;
let analysisJob = null;
let analysisBusy = false;
let preparedArchive = null;
let matrixController = null;
let resultScript = "ru";
const objectUrls = new Map();
const pcmCache = new Map();

const tracker = new KeyTracker({
  scriptContext: guessScriptFromNavigator(),
  onChange: (state) => renderTypingState(state),
});

function mode() {
  return ui.modeInputs.find((input) => input.checked)?.value === "phrase" ? "prompt" : "freeform";
}

function analysisUnit() {
  return ui.analysisInputs.find((input) => input.checked)?.value === "pooled" ? "pooled" : "single";
}

function selectedTakes() {
  return takes.filter((take) => selectedTakeIds.has(take.id)).sort((a, b) => a.id.localeCompare(b.id));
}

function setStatus(message, error = false) {
  ui.status.textContent = message;
  ui.status.dataset.state = error ? "error" : "normal";
}

function showWarning(element, message = "") {
  element.textContent = message;
  element.classList.toggle("hidden", !message);
}

function formatDuration(seconds = 0) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${rest.toFixed(1).padStart(4, "0")}`;
}

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
}

function dateLabel(value) {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(value));
}

function safeFilename(value) {
  const cleaned = String(value || "recording").trim().replace(/[^a-zA-Z0-9а-яА-ЯёЁ._-]+/gu, "_");
  return cleaned.slice(0, 80) || "recording";
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function cssColor(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function drawWaveform(canvas, samples = new Float32Array()) {
  const context = canvas.getContext("2d");
  const { width, height } = canvas;
  context.clearRect(0, 0, width, height);
  context.fillStyle = cssColor("--surface-alt");
  context.fillRect(0, 0, width, height);
  context.strokeStyle = cssColor("--border");
  context.beginPath();
  context.moveTo(0, height / 2);
  context.lineTo(width, height / 2);
  context.stroke();
  if (!samples.length) return;
  const stride = Math.max(1, Math.floor(samples.length / width));
  context.strokeStyle = cssColor("--accent");
  context.lineWidth = 1;
  context.beginPath();
  for (let x = 0; x < width; x += 1) {
    let minimum = 1;
    let maximum = -1;
    const start = x * stride;
    const end = Math.min(samples.length, start + stride);
    for (let index = start; index < end; index += 1) {
      minimum = Math.min(minimum, samples[index]);
      maximum = Math.max(maximum, samples[index]);
    }
    context.moveTo(x, (1 - maximum) * height / 2);
    context.lineTo(x, (1 - minimum) * height / 2);
  }
  context.stroke();
}

async function pcmForTake(take) {
  if (pcmCache.has(take.id)) return pcmCache.get(take.id);
  const decoded = decodeWav(await take.audioBlob.arrayBuffer());
  const mono = decoded.channelMajor.length === 1
    ? decoded.channelMajor[0]
    : Float32Array.from({ length: decoded.frames }, (_, frame) =>
      decoded.channelMajor.reduce((sum, channel) => sum + channel[frame], 0) / decoded.channels);
  pcmCache.set(take.id, mono);
  return mono;
}

function setSessionState(next) {
  sessionState = next;
  const labels = { idle: "ожидание", ready: "готово", preparing: "подготовка", recording: "запись", paused: "пауза", saving: "сохранение", done: "завершено" };
  ui.state.textContent = labels[next] || next;
  ui.state.className = `badge ${next}`;
  ui.indicator.dataset.state = next;
  updateControls();
}

function updateControls() {
  const active = ["preparing", "recording", "paused", "saving"].includes(sessionState);
  ui.start.disabled = active || analysisBusy;
  ui.pause.disabled = !["recording", "paused"].includes(sessionState);
  ui.pause.lastElementChild.textContent = sessionState === "paused" ? "Продолжить" : "Пауза";
  ui.pause.title = sessionState === "paused" ? "Продолжить запись" : "Приостановить запись";
  ui.finish.disabled = !["recording", "paused"].includes(sessionState);
  ui.micButton.disabled = active;
  ui.audioInput.disabled = !capture.audioContext || active;
  for (const input of [...ui.modeInputs, ...ui.analysisInputs]) input.disabled = active || analysisBusy;
  ui.promptText.disabled = active;
  ui.language.disabled = active;
  const chosen = selectedTakes();
  ui.selectAll.disabled = !takes.length;
  ui.deleteTakes.disabled = !chosen.length || active || analysisBusy;
  ui.analyze.disabled = !chosen.length || analysisBusy;
  ui.rerun.disabled = !chosen.length || !analyses.length || analysisBusy;
  ui.prepare.disabled = !chosen.length || analysisBusy;
  ui.cancelAnalysis.disabled = !analysisJob;
  ui.exportResults.disabled = !preparedArchive || analysisBusy;
  const currentAnalysis = currentTakeId ? latestSingleAnalysis(currentTakeId) : null;
  ui.currentDownload.disabled = !currentTakeId || !currentAnalysis;
}

function populateLanguages() {
  ui.language.replaceChildren();
  for (const [id, label] of Object.entries(SCRIPT_LABELS)) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = label;
    ui.language.append(option);
  }
  ui.language.value = tracker.scriptContext;
}

function renderTypingState(state = tracker.getViewState()) {
  ui.keyCount.textContent = String(state.eventCount);
  ui.script.textContent = SCRIPT_LABELS[state.scriptContext] || "—";
  ui.language.value = state.scriptContext;
  const isPrompt = state.mode === "prompt";
  ui.viewport.dataset.recordingMode = state.mode;
  ui.modeLabel.textContent = isPrompt ? "Свой промпт" : "Свободный ввод";
  ui.promptDisplay.classList.toggle("hidden", !isPrompt);
  ui.typedDisplay.classList.toggle("hidden", isPrompt);
  ui.promptProgress.classList.toggle("hidden", !isPrompt);
  if (isPrompt) {
    ui.promptDisplay.innerHTML = renderPromptMarkup(state.prompt, state.promptIndex);
    const supported = [...state.prompt].filter((char) => char === "\n" || char === "\t" || /[\x20-\x7e\u0400-\u04ff№]/u.test(char));
    ui.promptProgress.textContent = `${Math.round(state.promptProgress * supported.length)} из ${supported.length}`;
    requestAnimationFrame(() => ui.promptDisplay.querySelector(".current")?.scrollIntoView({ block: "nearest", inline: "nearest" }));
  } else {
    ui.typedDisplay.textContent = state.freeformText || (state.active ? "Печатайте здесь…" : "Нажмите «Начать», затем печатайте в этом окне.");
  }
}

function applyMode() {
  const currentMode = mode();
  ui.phraseFields.classList.toggle("hidden", currentMode !== "prompt");
  if (!["recording", "paused"].includes(sessionState)) {
    tracker.configure({ mode: currentMode, prompt: ui.promptText.value, scriptContext: ui.language.value });
  }
}

function openTab(name) {
  for (const tab of ui.tabs) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  for (const panel of ui.panels) panel.classList.toggle("hidden", panel.dataset.tabPanel !== name);
  if (name === "results" && activeAnalysisId) renderActiveAnalysis();
}

async function applyTheme(theme) {
  const resolved = theme === "dark" || theme === "light" ? theme : "system";
  if (resolved === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = resolved;
  ui.theme.dataset.theme = resolved;
  ui.theme.setAttribute("aria-pressed", String(resolved !== "system"));
  ui.theme.querySelector("[data-theme-icon]").textContent = resolved === "dark" ? "☀" : "◐";
  await store?.setPreference(THEME_ID, resolved, PROJECT_ID);
  const recent = capture.chunks.slice(-80);
  const recentLength = recent.reduce((sum, chunk) => sum + chunk.length, 0);
  const recentSamples = new Float32Array(recentLength);
  let recentOffset = 0;
  for (const chunk of recent) { recentSamples.set(chunk, recentOffset); recentOffset += chunk.length; }
  drawWaveform(ui.liveWaveform, recentSamples);
  if (!currentTakeId) drawWaveform(ui.currentWaveform);
  for (const take of takes) {
    const canvas = ui.takeList.querySelector(`[data-take-id="${CSS.escape(take.id)}"] [data-take-waveform]`);
    if (canvas) drawWaveform(canvas, await pcmForTake(take));
  }
  if (currentTakeId) drawWaveform(ui.currentWaveform, await pcmForTake(takes.find((take) => take.id === currentTakeId)));
  matrixController?.render();
}

function configureCaptureCallbacks() {
  capture.onLevel = (level) => {
    const amplitude = Math.max(level.rms || 0, 1e-6);
    const db = Math.max(-60, Math.min(0, 20 * Math.log10(amplitude)));
    ui.levelBar.style.width = `${((db + 60) / 60) * 100}%`;
    ui.levelValue.value = db <= -59.9 ? "−∞ дБ" : `${db.toFixed(1)} дБ`;
    ui.level.setAttribute("aria-valuenow", db.toFixed(1));
  };
  capture.onFrame = () => {
    ui.duration.textContent = formatDuration(capture.durationSeconds);
    ui.size.textContent = formatBytes(44 + capture.byteLength);
    ui.waveformState.textContent = capture.level.clipping ? "перегрузка" : "запись";
    const recent = capture.chunks.slice(-80);
    const length = recent.reduce((sum, chunk) => sum + chunk.length, 0);
    const samples = new Float32Array(length);
    let offset = 0;
    for (const chunk of recent) { samples.set(chunk, offset); offset += chunk.length; }
    drawWaveform(ui.liveWaveform, samples);
    showWarning(ui.dataWarning, capture.byteLength > LARGE_RECORDING_BYTES
      ? "Запись уже занимает больше 100 МБ. Её можно продолжить, но итоговый архив будет большим."
      : "");
  };
  capture.onClip = () => setStatus("Сигнал перегружен. Отодвиньте микрофон или уменьшите усиление.", true);
  capture.onError = () => setStatus("Не удалось сохранить контрольную точку. Запись остаётся в памяти до завершения.", true);
}

async function requestMicrophone(deviceId = null) {
  try {
    ui.micState.textContent = "Запрос доступа";
    ui.micState.dataset.state = "pending";
    if (capture.audioContext) await capture.release();
    capture.setDevice(deviceId && deviceId !== "default" ? deviceId : null);
    await capture.init();
    await capture.audioContext.resume();
    const devices = await listAudioInputDevices();
    ui.audioInput.replaceChildren();
    for (const [index, device] of devices.entries()) {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || `Микрофон ${index + 1}`;
      option.selected = device.deviceId === capture.selectedDeviceId;
      ui.audioInput.append(option);
    }
    ui.micState.textContent = "Доступ разрешён";
    ui.micState.dataset.state = "ready";
    ui.micStatus.textContent = "Проверьте уровень и выберите устройство.";
    setSessionState("ready");
    setStatus("Микрофон готов. Можно начинать запись.");
  } catch (error) {
    ui.micState.textContent = "Нет доступа";
    ui.micState.dataset.state = "error";
    ui.micStatus.textContent = "Разрешите доступ в настройках браузера и попробуйте снова.";
    setStatus(`Микрофон недоступен: ${error.message}`, true);
  }
}

async function startRecording() {
  try {
    if (!capture.audioContext) await requestMicrophone();
    if (!capture.audioContext) return;
    if (mode() === "prompt" && !ui.promptText.value.trim()) {
      setStatus("Добавьте текст для набора.", true);
      ui.promptText.focus();
      return;
    }
    preparedArchive = null;
    capture.reset();
    tracker.configure({ mode: mode(), prompt: ui.promptText.value, scriptContext: ui.language.value });
    const takeId = createStableId("take");
    currentDraft = {
      id: createStableId("draft"), projectId: PROJECT_ID, takeId,
      createdAt: new Date().toISOString(), mode: mode(), prompt: mode() === "prompt" ? ui.promptText.value : null,
      scriptContext: ui.language.value, sampleRate: capture.sampleRate, events: [], status: "recording",
    };
    draftWriter = createDraftCheckpointWriter(store, {
      draftId: currentDraft.id, projectId: PROJECT_ID, batchSize: 48, flushMs: 1000, draft: currentDraft,
    });
    draftWriter.onError = (error) => capture.onError?.(error);
    capture.setCheckpointWriter(draftWriter);
    setSessionState("preparing");
    await capture.start();
    tracker.start();
    setSessionState("recording");
    ui.currentTake.classList.add("hidden");
    ui.duration.textContent = "00:00.0";
    ui.size.textContent = "0 Б";
    ui.waveformState.textContent = "запись";
    drawWaveform(ui.liveWaveform);
    ui.viewport.focus();
    setStatus("Идёт запись. Все поддерживаемые нажатия сохраняются.");
  } catch (error) {
    setStatus(`Не удалось начать запись: ${error.message}`, true);
  }
}

async function togglePause(reason = "") {
  if (sessionState === "recording") {
    capture.pause();
    tracker.pause();
    setSessionState("paused");
    ui.waveformState.textContent = "пауза";
    draftWriter?.update({ status: "paused", events: tracker.events });
    try {
      await draftWriter?.flush({ status: "paused", events: tracker.events });
    } catch (error) {
      capture.onError?.(error);
    }
    setStatus(reason || "Запись приостановлена. Пауза не добавляет тишину в аудио.");
  } else if (sessionState === "paused") {
    setSessionState("preparing");
    await capture.resume();
    tracker.resume();
    setSessionState("recording");
    ui.waveformState.textContent = "запись";
    draftWriter?.update({ status: "recording", events: tracker.events });
    ui.viewport.focus();
    setStatus("Запись продолжена.");
  }
}

async function finishRecording() {
  if (!["recording", "paused"].includes(sessionState)) return;
  setSessionState("saving");
  tracker.stop();
  draftWriter?.update({ events: tracker.events });
  try {
    await capture.finish();
    const samples = capture.getInterleavedAudio();
    const events = tracker.events.map((event) => ({
      ...event,
      sample_index: capture.clampEventSampleIndex(event.sample_index),
    }));
    const audioBlob = encodeMonoFloat32Wav(samples, capture.sampleRate);
    const audioSha256 = await sha256Hex(audioBlob);
    const takeHash = await stableJsonHash({ audioSha256, events });
    const view = tracker.getViewState();
    const take = {
      id: currentDraft.takeId,
      projectId: PROJECT_ID,
      name: `Запись ${takes.length + 1}`,
      createdAt: currentDraft.createdAt,
      updatedAt: new Date().toISOString(),
      status: "completed",
      mode: currentDraft.mode,
      prompt: currentDraft.prompt,
      sampleRate: capture.sampleRate,
      channels: 1,
      sampleFormat: "float32",
      frames: samples.length,
      durationSeconds: samples.length / capture.sampleRate,
      inputChannels: capture.inputChannels,
      timeline: capture.getTimeline(),
      events,
      eventCount: events.length,
      scriptContexts: [...new Set(events.map((event) => event.script_context))],
      promptCompleted: view.promptComplete,
      audioBlob,
      audioSha256,
      hash: takeHash,
    };
    await store.putTake(take);
    await store.deleteDraftCascade(currentDraft.id);
    selectedTakeIds.add(take.id);
    await persistSelection();
    takes.push(take);
    currentTakeId = take.id;
    pcmCache.set(take.id, samples);
    setSessionState("done");
    setStatus("Запись сохранена локально. Выберите нужные записи на вкладке «Данные».");
    await renderTakes();
    showCurrentTake(take);
  } catch (error) {
    setSessionState("idle");
    setStatus(`Не удалось завершить запись: ${error.message}. Контрольная копия сохранена локально.`, true);
  } finally {
    capture.setCheckpointWriter(null);
    draftWriter = null;
    currentDraft = null;
    updateControls();
    updateStorageUsage();
  }
}

function showCurrentTake(take) {
  if (!take) return;
  currentTakeId = take.id;
  ui.currentTake.classList.remove("hidden");
  setAudioUrl(ui.currentPlayer, take);
  void pcmForTake(take).then((samples) => drawWaveform(ui.currentWaveform, samples));
  updateControls();
}

function setAudioUrl(audio, take) {
  const key = `${take.id}:${audio.dataset.role || audio.id || "audio"}`;
  const previous = objectUrls.get(key);
  if (previous) URL.revokeObjectURL(previous);
  const url = URL.createObjectURL(take.audioBlob);
  objectUrls.set(key, url);
  audio.src = url;
}

async function persistSelection() {
  await store.setSelection(SELECTION_ID, [...selectedTakeIds], PROJECT_ID);
  preparedArchive = null;
  updateControls();
}

function latestSingleAnalysis(takeId) {
  const take = takes.find((item) => item.id === takeId);
  return analyses
    .filter((analysis) => analysis.analysis_unit === "single" && analysis.takeIds?.length === 1 && analysis.takeIds[0] === takeId && analysis.take_hashes?.[0] === take?.hash)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
}

async function renderTakes() {
  ui.takeCount.textContent = String(takes.length);
  ui.takesEmpty.classList.toggle("hidden", Boolean(takes.length));
  ui.takeList.replaceChildren();
  const ordered = takes.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  for (const take of ordered) {
    const row = ui.takeTemplate.content.firstElementChild.cloneNode(true);
    row.dataset.takeId = take.id;
    const checkbox = row.querySelector("[data-take-select]");
    checkbox.checked = selectedTakeIds.has(take.id);
    checkbox.addEventListener("change", async () => {
      if (checkbox.checked) selectedTakeIds.add(take.id); else selectedTakeIds.delete(take.id);
      await persistSelection();
      renderSelectionState();
    });
    row.querySelector("[data-take-name]").textContent = take.name;
    row.querySelector("[data-take-details]").textContent = `${dateLabel(take.createdAt)} · ${formatDuration(take.durationSeconds)} · ${take.events.length} клавиш · ${formatBytes(take.audioBlob.size)}`;
    row.querySelector("[data-take-mode]").textContent = take.mode === "prompt" ? "Свой промпт" : "Свободный ввод";
    row.querySelector("[data-take-warning]").textContent = take.status === "incomplete" ? "Неполная запись: включите её только после проверки." : "";
    const analysis = latestSingleAnalysis(take.id);
    row.querySelector("[data-take-status]").textContent = analysis ? statusLabel(analysis.status) : "Без анализа";
    const audio = row.querySelector("[data-take-audio]");
    audio.dataset.role = "list";
    setAudioUrl(audio, take);
    const canvas = row.querySelector("[data-take-waveform]");
    void pcmForTake(take).then((samples) => drawWaveform(canvas, samples));
    row.querySelector("[data-take-rename]").addEventListener("click", () => beginRename(row, take));
    const download = row.querySelector("[data-take-download]");
    download.disabled = !analysis;
    download.addEventListener("click", () => downloadTakeArchive(take));
    row.querySelector("[data-take-delete]").addEventListener("click", () => deleteTake(take));
    ui.takeList.append(row);
  }
  renderSelectionState();
}

function renderSelectionState() {
  const chosen = selectedTakes();
  const allSelected = takes.length && chosen.length === takes.length;
  ui.selectAll.textContent = allSelected ? "Снять выбор" : "Выбрать все";
  const incomplete = chosen.filter((take) => take.status === "incomplete").length;
  showWarning(ui.analysisWarning, incomplete
    ? `Выбрано неполных записей: ${incomplete}. Они могут содержать обрезанный звук.`
    : chosen.length ? `Выбрано записей: ${chosen.length}. Архив будет собран только из них.` : "Выберите хотя бы одну запись на вкладке «Данные»."
  );
  updateControls();
}

function beginRename(row, take) {
  const label = row.querySelector("[data-take-name]");
  const input = document.createElement("input");
  input.type = "text";
  input.value = take.name;
  input.maxLength = 80;
  label.replaceWith(input);
  input.focus();
  input.select();
  const save = async () => {
    take.name = input.value.trim() || take.name;
    take.updatedAt = new Date().toISOString();
    await store.putTake(take);
    preparedArchive = null;
    await renderTakes();
  };
  input.addEventListener("blur", save, { once: true });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
    if (event.key === "Escape") { input.value = take.name; input.blur(); }
  });
}

async function deleteTake(take) {
  if (!confirm(`Удалить «${take.name}» вместе с результатами анализа?`)) return;
  await store.deleteTakeCascade(take.id);
  selectedTakeIds.delete(take.id);
  pcmCache.delete(take.id);
  takes = takes.filter((item) => item.id !== take.id);
  analyses = analyses.filter((analysis) => !analysis.takeIds?.includes(take.id));
  if (currentTakeId === take.id) {
    currentTakeId = null;
    ui.currentTake.classList.add("hidden");
  }
  if (activeAnalysisId && !analyses.some((analysis) => analysis.id === activeAnalysisId)) activeAnalysisId = null;
  await persistSelection();
  await renderTakes();
  renderHistory();
  updateStorageUsage();
}

async function downloadTakeArchive(take) {
  const analysis = latestSingleAnalysis(take.id);
  if (!analysis) return;
  const blob = await buildFinalArchive({ project, takes: [take], analyses: [analysis] });
  downloadBlob(blob, `${safeFilename(take.name)}.zip`);
}

async function updateStorageUsage() {
  const estimate = await getStorageQuota();
  ui.storageUsage.textContent = estimate.supported
    ? `Локально занято ${formatBytes(estimate.usage)} из ${formatBytes(estimate.quota)}`
    : `В записях: ${formatBytes(takes.reduce((sum, take) => sum + take.audioBlob.size, 0))}`;
}

async function recoverDrafts() {
  const drafts = await store.listDrafts(PROJECT_ID);
  let recovered = 0;
  for (const draft of drafts) {
    if (draft.status === "discarded") { await store.deleteDraftCascade(draft.id); continue; }
    if (draft.takeId && await store.getTake(draft.takeId)) {
      await store.deleteDraftCascade(draft.id);
      continue;
    }
    const chunks = (await store.listDraftChunks(draft.id)).sort((a, b) => a.index - b.index);
    if (!chunks.length) { await store.deleteDraftCascade(draft.id); continue; }
    const arrays = await Promise.all(chunks.map(async (chunk) => new Float32Array(await chunk.pcm.arrayBuffer())));
    const total = arrays.reduce((sum, array) => sum + array.length, 0);
    const samples = new Float32Array(total);
    let offset = 0;
    for (const array of arrays) { samples.set(array, offset); offset += array.length; }
    const sampleRate = draft.capture?.sampleRate || draft.sampleRate || 48000;
    const audioBlob = encodeMonoFloat32Wav(samples, sampleRate);
    const audioSha256 = await sha256Hex(audioBlob);
    const events = (draft.events || []).map((event) => ({ ...event, sample_index: Math.min(event.sample_index, samples.length) }));
    const take = {
      id: draft.takeId || createStableId("take"), projectId: PROJECT_ID,
      name: `Восстановленная запись ${takes.length + recovered + 1}`,
      createdAt: draft.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(),
      status: "incomplete", mode: draft.mode || "freeform", prompt: draft.prompt || null,
      sampleRate, channels: 1, sampleFormat: "float32", frames: samples.length,
      durationSeconds: samples.length / sampleRate, inputChannels: draft.capture?.inputChannels || 1,
      timeline: draft.capture?.timeline || null, events, eventCount: events.length,
      scriptContexts: [...new Set(events.map((event) => event.script_context))],
      promptCompleted: false, audioBlob, audioSha256,
      hash: await stableJsonHash({ audioSha256, events }),
    };
    await store.putTake(take);
    await store.deleteDraftCascade(draft.id);
    pcmCache.set(take.id, samples);
    recovered += 1;
  }
  if (recovered) showWarning(ui.dataWarning, `Восстановлено неполных записей после прерванной сессии: ${recovered}. Они не выбраны автоматически.`);
}

function analysisCacheKey(unit, chosen, singleTakeId = null) {
  const relevant = unit === "single" ? chosen.filter((take) => take.id === singleTakeId) : chosen;
  return stableJsonHash({
    baselineVersion: BASELINE_VERSION,
    unit,
    singleTakeId,
    takes: relevant.map((take) => ({ id: take.id, hash: take.hash })),
  });
}

function updateProgress({ percent = 0, message = "Подготовка анализа" } = {}) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  ui.progress.classList.remove("hidden");
  ui.progress.setAttribute("aria-hidden", "false");
  ui.progress.setAttribute("aria-valuenow", String(value));
  ui.progressBar.style.width = `${value}%`;
  ui.progressLabel.textContent = message;
}

function clearProgress() {
  ui.progress.classList.add("hidden");
  ui.progress.setAttribute("aria-hidden", "true");
  ui.progressBar.style.width = "0%";
  ui.progressLabel.textContent = "";
}

async function decodedAnalysisTake(take) {
  return {
    id: take.id,
    hash: take.hash,
    mono: (await pcmForTake(take)).slice(),
    sampleRate: take.sampleRate,
    events: take.events,
  };
}

async function analysisPayloadFor(payloadTakes) {
  const featureTakes = [];
  const rawTakes = [];
  for (const take of payloadTakes) {
    const cacheId = featureExtractionCacheKey(take);
    const cached = await store.getFeatureCache(cacheId);
    if (cached?.takeHash === take.hash && cached.featureTake) featureTakes.push(cached.featureTake);
    else rawTakes.push(await decodedAnalysisTake(take));
  }
  return { featureTakes, rawTakes };
}

async function ensureOneAnalysis(unit, chosen, singleTakeId = null, force = false) {
  const cacheKey = await analysisCacheKey(unit, chosen, singleTakeId);
  const cached = analyses
    .filter((analysis) => analysis.cacheKey === cacheKey)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  if (cached && !force) return cached;
  const payloadTakes = unit === "single" ? chosen.filter((take) => take.id === singleTakeId) : chosen;
  const { featureTakes, rawTakes } = await analysisPayloadFor(payloadTakes);
  analysisJob = runBaselineInWorker({ takes: rawTakes, featureTakes, analysisUnit: unit, singleTakeId }, {
    onProgress: ({ percent, message }) => updateProgress({ percent, message }),
  });
  updateControls();
  const { analysis, featureTakes: extracted = [] } = await analysisJob;
  analysisJob = null;
  for (const featureTake of extracted) {
    await store.putFeatureCache({
      id: featureTake.cache_key,
      projectId: PROJECT_ID,
      takeId: featureTake.take_id,
      takeHash: featureTake.take_hash,
      baselineVersion: BASELINE_VERSION,
      featureTake,
    });
  }
  const createdAt = new Date().toISOString();
  const record = {
    ...analysis,
    id: createStableId("analysis"),
    projectId: PROJECT_ID,
    takeIds: analysis.take_ids,
    cacheKey,
    createdAt,
    updatedAt: createdAt,
  };
  await store.putAnalysis(record);
  analyses.push(record);
  preparedArchive = null;
  return record;
}

async function ensureAnalyses({ singles = false, pooled = false, force = false } = {}) {
  const chosen = selectedTakes();
  if (!chosen.length) throw new Error("Сначала выберите записи.");
  const completed = [];
  if (singles) {
    for (let index = 0; index < chosen.length; index += 1) {
      updateProgress({ percent: (index / chosen.length) * 100, message: `Запись ${index + 1} из ${chosen.length}` });
      completed.push(await ensureOneAnalysis("single", chosen, chosen[index].id, force));
    }
  }
  if (pooled) completed.push(await ensureOneAnalysis("pooled", chosen, null, force));
  return completed;
}

async function runRequestedAnalysis(force = false) {
  analysisBusy = true;
  preparedArchive = null;
  updateControls();
  try {
    const unit = analysisUnit();
    const completed = await ensureAnalyses({ singles: unit === "single", pooled: unit === "pooled", force });
    activeAnalysisId = completed.at(-1)?.id || activeAnalysisId;
    renderHistory();
    renderActiveAnalysis();
    await renderTakes();
    openTab("results");
  } catch (error) {
    if (error.name !== "AbortError") showWarning(ui.analysisWarning, `Анализ не завершён: ${error.message}`);
  } finally {
    analysisJob = null;
    analysisBusy = false;
    clearProgress();
    updateControls();
  }
}

async function prepareArchive() {
  analysisBusy = true;
  updateControls();
  try {
    const chosen = selectedTakes();
    const required = await ensureAnalyses({ singles: true, pooled: true, force: false });
    preparedArchive = await buildFinalArchive({ project, takes: chosen, analyses: required });
    activeAnalysisId = required.at(-1)?.id || activeAnalysisId;
    renderHistory();
    renderActiveAnalysis();
    showWarning(ui.analysisWarning, "Архив готов. Аудио сохранено в моно Float32 WAV; размер зависит от длительности выбранных записей.");
  } catch (error) {
    if (error.name !== "AbortError") showWarning(ui.analysisWarning, `Не удалось подготовить архив: ${error.message}`);
  } finally {
    analysisJob = null;
    analysisBusy = false;
    clearProgress();
    updateControls();
  }
}

function statusLabel(status) {
  return { success: "Готово", insufficient: "Мало данных", failure: "Ошибка" }[status] || status;
}

function renderHistory() {
  const ordered = analyses.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  ui.runCount.textContent = String(ordered.length);
  ui.runHistoryEmpty.classList.toggle("hidden", Boolean(ordered.length));
  ui.runHistory.replaceChildren();
  for (const analysis of ordered) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "run-history-button";
    button.classList.toggle("is-active", analysis.id === activeAnalysisId);
    const scope = analysis.analysis_unit === "pooled" ? `Общий пул · ${analysis.takeIds.length}` : "Отдельная запись";
    button.innerHTML = `<strong>${scope}</strong><span>${dateLabel(analysis.createdAt)} · ${statusLabel(analysis.status)}</span>`;
    button.addEventListener("click", () => { activeAnalysisId = analysis.id; renderHistory(); renderActiveAnalysis(); });
    item.append(button);
    ui.runHistory.append(item);
  }
}

function renderActiveAnalysis() {
  const analysis = analyses.find((record) => record.id === activeAnalysisId);
  ui.resultsEmpty.classList.toggle("hidden", Boolean(analysis));
  ui.resultsContent.classList.toggle("hidden", !analysis);
  if (!analysis) return;
  matrixController?.destroy?.();
  matrixController = renderResults({
    analysis,
    metricsContainer: ui.metricsCards,
    correlationCanvas: ui.correlationCanvas,
    correlationResetButton: ui.zoomReset,
    correlationTooltip: ui.correlationTooltip,
    metricsJson: ui.metricsJson,
    resultsPanel: ui.resultsContent,
    script: resultScript,
  });
  ui.analysisScope.textContent = analysis.analysis_unit === "pooled" ? `Общий пул · ${analysis.takeIds.length}` : "Отдельная запись";
  const scriptResult = analysis.scripts?.[resultScript];
  let warning = "";
  if (!scriptResult || scriptResult.status === "insufficient") warning = "Недостаточно данных: нужны минимум две клавиши, каждая хотя бы с двумя примерами.";
  else if (scriptResult.status === "failure") warning = `Техническая ошибка: ${scriptResult.error || "анализ не выполнен"}.`;
  else {
    const parts = [];
    if (scriptResult.dropped?.length) parts.push(`исключены одиночные классы: ${scriptResult.dropped.map((item) => item.key).join(", ")}`);
    if (scriptResult.warnings?.length) parts.push(`мало примеров (2–4): ${scriptResult.warnings.map((item) => item.key).join(", ")}`);
    warning = parts.join("; ");
  }
  showWarning(ui.metricsWarning, warning);
  updateZoomLabel();
}

function updateZoomLabel() {
  ui.zoomValue.value = `${Math.round((matrixController?.zoom || 1) * 100)}%`;
}

async function exportBackup() {
  const blob = await buildProjectBackupArchive({ store, projectId: PROJECT_ID });
  downloadBlob(blob, `typing-sound-backup-${new Date().toISOString().slice(0, 10)}.zip`);
}

async function importBackup(file) {
  const counts = await importProjectBackupArchive({ store, archive: file });
  await recoverDrafts();
  await loadProjectData();
  showWarning(ui.dataWarning, `Импорт завершён: обновлено записей ${counts.takes}, анализов ${counts.analyses}.`);
}

async function loadProjectData() {
  takes = await store.listTakes(PROJECT_ID);
  analyses = await store.listAnalyses(PROJECT_ID);
  const saved = await store.getSelection(SELECTION_ID, null);
  selectedTakeIds = new Set(Array.isArray(saved) ? saved.filter((id) => takes.some((take) => take.id === id)) : takes.filter((take) => take.status === "completed").map((take) => take.id));
  activeAnalysisId = analyses.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]?.id || null;
  await renderTakes();
  renderHistory();
  renderSelectionState();
  updateStorageUsage();
}

function bindEvents() {
  for (const [index, tab] of ui.tabs.entries()) {
    tab.addEventListener("click", () => openTab(tab.dataset.tab));
    tab.addEventListener("keydown", (event) => {
      const directions = { ArrowLeft: -1, ArrowRight: 1, Home: -index, End: ui.tabs.length - 1 - index };
      if (!Object.hasOwn(directions, event.key)) return;
      event.preventDefault();
      const nextIndex = (index + directions[event.key] + ui.tabs.length) % ui.tabs.length;
      openTab(ui.tabs[nextIndex].dataset.tab);
      ui.tabs[nextIndex].focus();
    });
  }
  for (const button of ui.openTabButtons) button.addEventListener("click", () => openTab(button.dataset.openTab));
  ui.theme.addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
    void applyTheme(dark ? "light" : "dark");
  });
  ui.micButton.addEventListener("click", () => requestMicrophone());
  ui.audioInput.addEventListener("change", () => requestMicrophone(ui.audioInput.value));
  for (const input of ui.modeInputs) input.addEventListener("change", applyMode);
  ui.promptText.addEventListener("input", applyMode);
  ui.language.addEventListener("change", () => { tracker.setScriptContext(ui.language.value); applyMode(); });
  ui.start.addEventListener("click", startRecording);
  ui.pause.addEventListener("click", () => togglePause());
  ui.finish.addEventListener("click", finishRecording);
  ui.currentDownload.addEventListener("click", () => {
    const take = takes.find((item) => item.id === currentTakeId);
    if (take) void downloadTakeArchive(take);
  });
  document.addEventListener("keydown", (event) => {
    if (sessionState !== "recording") return;
    const record = tracker.handle(event, capture.getEventTimestamp().sampleIndex);
    if (record) draftWriter?.update({ events: tracker.events, scriptContext: tracker.scriptContext });
  }, true);
  window.addEventListener("blur", () => {
    if (sessionState === "recording") void togglePause("Запись приостановлена, потому что окно потеряло фокус.");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && sessionState === "recording") void togglePause("Запись приостановлена, потому что вкладка скрыта.");
  });
  ui.selectAll.addEventListener("click", async () => {
    if (selectedTakeIds.size === takes.length) selectedTakeIds.clear();
    else selectedTakeIds = new Set(takes.map((take) => take.id));
    await persistSelection();
    await renderTakes();
  });
  ui.deleteTakes.addEventListener("click", async () => {
    const chosen = selectedTakes();
    if (!chosen.length || !confirm(`Удалить выбранные записи (${chosen.length}) и связанные результаты?`)) return;
    for (const take of chosen) await store.deleteTakeCascade(take.id);
    takes = takes.filter((take) => !selectedTakeIds.has(take.id));
    analyses = await store.listAnalyses(PROJECT_ID);
    selectedTakeIds.clear();
    await persistSelection();
    await renderTakes();
    renderHistory();
    updateStorageUsage();
  });
  ui.backup.addEventListener("click", () => exportBackup().catch((error) => showWarning(ui.dataWarning, error.message)));
  ui.importBackup.addEventListener("click", () => ui.importBackupInput.click());
  ui.importBackupInput.addEventListener("change", async () => {
    const [file] = ui.importBackupInput.files;
    if (file) await importBackup(file).catch((error) => showWarning(ui.dataWarning, `Импорт не выполнен: ${error.message}`));
    ui.importBackupInput.value = "";
  });
  ui.analyze.addEventListener("click", () => runRequestedAnalysis(false));
  ui.rerun.addEventListener("click", () => runRequestedAnalysis(true));
  ui.prepare.addEventListener("click", prepareArchive);
  ui.cancelAnalysis.addEventListener("click", () => analysisJob?.cancel());
  ui.exportResults.addEventListener("click", () => {
    if (preparedArchive) downloadBlob(preparedArchive, `typing-sound-data-${new Date().toISOString().slice(0, 10)}.zip`);
  });
  for (const input of ui.resultScripts) input.addEventListener("change", () => {
    resultScript = input.value;
    renderActiveAnalysis();
  });
  ui.zoomIn.addEventListener("click", () => { matrixController?.zoomBy(1.25); updateZoomLabel(); });
  ui.zoomOut.addEventListener("click", () => { matrixController?.zoomBy(0.8); updateZoomLabel(); });
  ui.zoomReset.addEventListener("click", () => requestAnimationFrame(updateZoomLabel));
  ui.correlationCanvas.addEventListener("wheel", () => requestAnimationFrame(updateZoomLabel), { passive: true });
  window.addEventListener("beforeunload", () => {
    if (sessionState === "recording") {
      capture.pause();
      tracker.pause();
      draftWriter?.update({ status: "paused", events: tracker.events });
    }
    for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  });
}

async function initialize() {
  configureCaptureCallbacks();
  bindEvents();
  populateLanguages();
  applyMode();
  drawWaveform(ui.liveWaveform);
  drawWaveform(ui.currentWaveform);
  try {
    store = await ProjectStore.open();
    project = await store.getProject(PROJECT_ID) || {
      id: PROJECT_ID,
      title: "Чья механика громче?",
      createdAt: new Date().toISOString(),
      archiveFormat: "typing-audio-v2",
    };
    await store.putProject(project);
    const theme = await store.getPreference(THEME_ID, "system");
    await recoverDrafts();
    await loadProjectData();
    await applyTheme(theme);
    void requestPersistentStorage();
    setSessionState("idle");
    updateControls();
  } catch (error) {
    setStatus(`Локальное хранилище недоступно: ${error.message}`, true);
    showWarning(ui.dataWarning, "Без IndexedDB записи нельзя надёжно сохранить. Откройте страницу в обычном окне браузера.");
  }
}

void initialize();
