import test from "node:test";
import assert from "node:assert/strict";

import { KeyTracker, normalizeKeydown } from "../js/keys.js";
import { isSupportedPromptCharacter, scriptFromCharacter } from "../js/languages.js";

function keyEvent(key, options = {}) {
  let prevented = false;
  return {
    key,
    code: options.code || (key.length === 1 ? `Key${key.toUpperCase()}` : key),
    location: 0,
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    getModifierState(name) {
      return Boolean(options.modifiers?.[name]);
    },
    preventDefault() {
      prevented = true;
    },
    wasPrevented() {
      return prevented;
    },
    ...options,
  };
}

test("normalizes printable and editing keys but ignores shortcuts and repeats", () => {
  assert.equal(normalizeKeydown(keyEvent("A", { shiftKey: true })), "a");
  assert.equal(normalizeKeydown(keyEvent("Backspace")), "backspace");
  assert.equal(normalizeKeydown(keyEvent("a", { repeat: true })), null);
  assert.equal(normalizeKeydown(keyEvent("c", { ctrlKey: true })), null);
});

test("detects Cyrillic and Latin scripts", () => {
  assert.equal(scriptFromCharacter("ф"), "ru");
  assert.equal(scriptFromCharacter("q"), "en");
  assert.equal(scriptFromCharacter("1"), null);
});

test("prompt mode preserves deviations and skips unsupported symbols", () => {
  const tracker = new KeyTracker({ scriptContext: "en" });
  tracker.configure({ mode: "prompt", prompt: "a🙂Б" });
  tracker.start();

  tracker.handle(keyEvent("x"), 10);
  assert.equal(tracker.getViewState().promptIndex, 0);
  assert.equal(tracker.getViewState().deviationCount, 1);

  tracker.handle(keyEvent("a"), 20);
  assert.equal(tracker.getViewState().promptProgress, 0.5);
  assert.equal(tracker.getViewState().skippedPromptCount, 2);

  tracker.handle(keyEvent("б"), 30);
  assert.equal(tracker.getViewState().promptComplete, true);
  assert.equal(tracker.getViewState().scriptContext, "ru");

  tracker.handle(keyEvent("!"), 40);
  assert.equal(tracker.getViewState().extraCount, 1);
  assert.equal(tracker.events.length, 4);
});

test("freeform mode echoes editing without losing raw events", () => {
  const tracker = new KeyTracker({ scriptContext: "en" });
  tracker.configure({ mode: "freeform" });
  tracker.start();
  tracker.handle(keyEvent("h"), 1);
  tracker.handle(keyEvent("i"), 2);
  tracker.handle(keyEvent("Backspace"), 3);
  tracker.handle(keyEvent("!"), 4);

  assert.equal(tracker.getViewState().freeformText, "h!");
  assert.deepEqual(
    tracker.events.map((event) => event.normalized_key),
    ["h", "i", "backspace", "!"],
  );
});

test("prompt support stays intentionally limited to direct RU/EN keyboard glyphs", () => {
  assert.equal(isSupportedPromptCharacter("№"), true);
  assert.equal(isSupportedPromptCharacter("—"), false);
  assert.equal(isSupportedPromptCharacter("🙂"), false);
});
