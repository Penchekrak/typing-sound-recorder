export const SCRIPT_IDS = Object.freeze(["ru", "en"]);

export const SCRIPT_LABELS = Object.freeze({
  ru: "Русский",
  en: "English",
});

export function scriptFromCharacter(value) {
  if (typeof value !== "string" || value.length !== 1) {
    return null;
  }
  if (/[Ѐ-ӿ]/u.test(value)) {
    return "ru";
  }
  if (/[A-Za-z]/u.test(value)) {
    return "en";
  }
  return null;
}

export function guessScriptFromNavigator(nav = globalThis.navigator) {
  const languages = [...(nav?.languages || []), nav?.language].filter(Boolean);
  return languages.some((tag) => String(tag).toLowerCase().startsWith("ru")) ? "ru" : "en";
}

export function normalizeCharacter(value) {
  const script = scriptFromCharacter(value);
  if (script === "ru") {
    return value.toLocaleLowerCase("ru-RU");
  }
  if (script === "en") {
    return value.toLocaleLowerCase("en-US");
  }
  return value;
}

export function isModeledLetter(value, script) {
  if (typeof value !== "string" || value.length !== 1) {
    return false;
  }
  return script === "ru" ? /[а-яё]/u.test(value) : /[a-z]/u.test(value);
}

export function isNeutralModelKey(value) {
  if (["enter", "tab", "backspace", "delete", " "].includes(value)) {
    return true;
  }
  return typeof value === "string" && value.length === 1 && !scriptFromCharacter(value);
}

export function isSupportedPromptCharacter(value) {
  if (value === "\n" || value === "\t") {
    return true;
  }
  if (typeof value !== "string" || value.length !== 1) {
    return false;
  }
  const point = value.codePointAt(0);
  return (point >= 0x20 && point <= 0x7e) || /[Ѐ-ӿ№]/u.test(value);
}
