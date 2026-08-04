import {
  guessScriptFromNavigator,
  isSupportedPromptCharacter,
  normalizeCharacter,
  scriptFromCharacter,
} from "./languages.js";

const EDIT_KEYS = new Map([
  ["Enter", "enter"],
  ["Tab", "tab"],
  ["Backspace", "backspace"],
  ["Delete", "delete"],
]);

function isPrintableKey(value) {
  return typeof value === "string" && [...value].length === 1 && !/\p{C}/u.test(value);
}

function isAltGraph(event) {
  return Boolean(event.getModifierState?.("AltGraph"));
}

export function normalizeKeydown(event) {
  if (event.repeat || event.metaKey || (event.ctrlKey && !isAltGraph(event))) {
    return null;
  }
  if (event.altKey && !isAltGraph(event)) {
    return null;
  }
  const edit = EDIT_KEYS.get(event.key);
  if (edit) {
    return edit;
  }
  if (!isPrintableKey(event.key)) {
    return null;
  }
  return normalizeCharacter(event.key);
}

function promptGlyph(normalizedKey) {
  if (normalizedKey === "enter") {
    return "\n";
  }
  if (normalizedKey === "tab") {
    return "\t";
  }
  if (normalizedKey === "backspace" || normalizedKey === "delete") {
    return null;
  }
  return normalizedKey;
}

function caseFold(value) {
  return normalizeCharacter(value);
}

function applyFreeformEdit(chars, key) {
  if (key === "backspace") {
    chars.pop();
    return;
  }
  if (key === "delete") {
    return;
  }
  const glyph = promptGlyph(key);
  if (glyph !== null) {
    chars.push(glyph);
  }
}

export class KeyTracker {
  constructor({ scriptContext = guessScriptFromNavigator(), onChange = null } = {}) {
    this.scriptContext = scriptContext;
    this.onChange = onChange;
    this.reset();
  }

  reset() {
    this.mode = "prompt";
    this.prompt = "";
    this.promptIndex = 0;
    this.events = [];
    this.freeformChars = [];
    this.deviationCount = 0;
    this.extraCount = 0;
    this.skippedPromptCount = 0;
    this.active = false;
    this.#skipUnsupportedPrompt();
    this.#emit();
  }

  configure({ mode, prompt = "", scriptContext = this.scriptContext }) {
    if (this.active) {
      throw new Error("Нельзя менять режим во время записи.");
    }
    this.mode = mode === "freeform" ? "freeform" : "prompt";
    this.prompt = String(prompt);
    this.scriptContext = scriptContext;
    this.promptIndex = 0;
    this.events = [];
    this.freeformChars = [];
    this.deviationCount = 0;
    this.extraCount = 0;
    this.skippedPromptCount = 0;
    this.#skipUnsupportedPrompt();
    this.#emit();
  }

  start() {
    this.active = true;
    this.#emit();
  }

  pause() {
    this.active = false;
    this.#emit();
  }

  resume() {
    this.active = true;
    this.#emit();
  }

  stop() {
    this.active = false;
    this.#emit();
  }

  setScriptContext(scriptContext) {
    if (scriptContext === "ru" || scriptContext === "en") {
      this.scriptContext = scriptContext;
      this.#emit();
    }
  }

  handle(event, sampleIndex) {
    if (!this.active) {
      return null;
    }
    const normalizedKey = normalizeKeydown(event);
    if (normalizedKey === null) {
      return null;
    }
    const detectedScript = scriptFromCharacter(normalizedKey);
    if (detectedScript) {
      this.scriptContext = detectedScript;
    }
    const record = {
      event_id: crypto.randomUUID(),
      sample_index: Math.max(0, Math.round(sampleIndex)),
      key: event.key,
      normalized_key: normalizedKey,
      code: event.code || "Unidentified",
      location: Number(event.location || 0),
      modifiers: {
        shift: Boolean(event.shiftKey),
        ctrl: Boolean(event.ctrlKey),
        alt: Boolean(event.altKey),
        meta: Boolean(event.metaKey),
        caps_lock: Boolean(event.getModifierState?.("CapsLock")),
        alt_graph: isAltGraph(event),
      },
      script_context: this.scriptContext,
    };
    this.events.push(record);
    event.preventDefault();

    if (this.mode === "freeform") {
      applyFreeformEdit(this.freeformChars, normalizedKey);
    } else {
      this.#applyPromptKey(normalizedKey);
    }
    this.#emit();
    return record;
  }

  getViewState() {
    const supportedTotal = [...this.prompt].filter(isSupportedPromptCharacter).length;
    const supportedDone = [...this.prompt.slice(0, this.promptIndex)].filter(
      isSupportedPromptCharacter,
    ).length;
    return {
      active: this.active,
      mode: this.mode,
      prompt: this.prompt,
      promptIndex: this.promptIndex,
      promptProgress: supportedTotal ? supportedDone / supportedTotal : 0,
      promptComplete: this.mode === "prompt" && this.promptIndex >= this.prompt.length,
      freeformText: this.freeformChars.join(""),
      eventCount: this.events.length,
      deviationCount: this.deviationCount,
      extraCount: this.extraCount,
      skippedPromptCount: this.skippedPromptCount,
      scriptContext: this.scriptContext,
    };
  }

  #applyPromptKey(key) {
    this.#skipUnsupportedPrompt();
    if (this.promptIndex >= this.prompt.length) {
      this.extraCount += 1;
      return;
    }
    const glyph = promptGlyph(key);
    if (glyph !== null && caseFold(glyph) === caseFold(this.prompt[this.promptIndex])) {
      this.promptIndex += 1;
      this.#skipUnsupportedPrompt();
      return;
    }
    this.deviationCount += 1;
  }

  #skipUnsupportedPrompt() {
    while (
      this.promptIndex < this.prompt.length &&
      !isSupportedPromptCharacter(this.prompt[this.promptIndex])
    ) {
      this.promptIndex += 1;
      this.skippedPromptCount += 1;
    }
  }

  #emit() {
    this.onChange?.(this.getViewState());
  }
}

export function renderPromptMarkup(prompt, currentIndex) {
  const escaped = (value) =>
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  let utf16Offset = 0;
  return [...prompt]
    .map((char) => {
      const index = utf16Offset;
      utf16Offset += char.length;
      const state = !isSupportedPromptCharacter(char)
        ? "skipped"
        : index < currentIndex
          ? "done"
          : index === currentIndex
            ? "current"
            : "pending";
      const display = char === "\n" ? "↵\n" : char === "\t" ? "⇥" : char;
      return `<span data-prompt-index="${index}" class="prompt-char ${state}">${escaped(display)}</span>`;
    })
    .join("");
}
