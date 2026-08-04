export const ARCHIVE_VERSION = 2;
export const PROJECT_STORE_VERSION = 2;

const id = { type: "string", minLength: 1 };

export const PROJECT_MANIFEST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://typing-audio.local/schema/project-manifest-v2.json",
  title: "Typing audio project archive",
  type: "object",
  required: ["archiveVersion", "kind", "createdAt", "project", "takes", "analyses"],
  properties: {
    archiveVersion: { const: ARCHIVE_VERSION },
    kind: { enum: ["typing-audio-final", "typing-audio-backup"] },
    createdAt: { type: "string", format: "date-time" },
    project: { type: "object" },
    takes: { type: "array", items: { type: "object", required: ["id"] } },
    analyses: { type: "array", items: { type: "object", required: ["id"] } },
  },
};

export const TAKE_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://typing-audio.local/schema/take-v2.json",
  title: "Typing audio take",
  type: "object",
  required: ["id", "sampleRate", "channels", "frames", "audioSha256"],
  properties: {
    id,
    sampleRate: { type: "integer", minimum: 1 },
    channels: { const: 1 },
    frames: { type: "integer", minimum: 0 },
    audioSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    timeline: { type: "object" },
  },
};

export const ANALYSIS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://typing-audio.local/schema/analysis-v2.json",
  title: "Typing audio analysis",
  type: "object",
  required: ["id"],
  properties: {
    id,
    take_ids: { type: "array", items: id },
    scripts: { type: "object", additionalProperties: { type: "object" } },
  },
};

export const EVENT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://typing-audio.local/schema/event-v2.json",
  title: "Typing audio keydown event",
  type: "object",
  additionalProperties: false,
  required: ["event_id", "sample_index", "key", "normalized_key", "code", "location", "modifiers", "script_context"],
  properties: {
    event_id: id,
    sample_index: { type: "integer", minimum: 0 },
    key: { type: "string", minLength: 1 },
    normalized_key: { type: "string", minLength: 1 },
    code: { type: "string", minLength: 1 },
    location: { type: "integer", minimum: 0 },
    modifiers: {
      type: "object",
      additionalProperties: false,
      required: ["shift", "ctrl", "alt", "meta", "caps_lock", "alt_graph"],
      properties: {
        shift: { type: "boolean" },
        ctrl: { type: "boolean" },
        alt: { type: "boolean" },
        meta: { type: "boolean" },
        caps_lock: { type: "boolean" },
        alt_graph: { type: "boolean" },
      },
    },
    script_context: { enum: ["ru", "en"] },
  },
};

export const SCHEMAS = Object.freeze({
  "project-manifest.schema.json": PROJECT_MANIFEST_SCHEMA,
  "take.schema.json": TAKE_SCHEMA,
  "analysis.schema.json": ANALYSIS_SCHEMA,
  "event.schema.json": EVENT_SCHEMA,
});

export function schemaFiles() {
  return Object.entries(SCHEMAS).map(([name, value]) => ({ name, text: `${JSON.stringify(value, null, 2)}\n` }));
}
