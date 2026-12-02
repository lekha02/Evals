import mongoose, { Schema, type InferSchemaType, type Model } from "mongoose";

export const PROVIDERS = [
  "openai-compatible",
  "azure-openai",
  "deepgram",
  "assemblyai",
  "elevenlabs",
  "gemini",
  "huggingface",
  "custom-http",
  "augnito",
] as const;
export type Provider = (typeof PROVIDERS)[number];

/** An ASR model/endpoint to evaluate. API keys live in .env; only the env var NAME is stored. */
const AsrModelSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    provider: { type: String, enum: PROVIDERS, required: true },
    modelId: { type: String, default: "" }, // e.g. whisper-1, nova-3, openai/whisper-large-v3
    baseUrl: { type: String, default: "" }, // override endpoint (Groq, local server, Azure endpoint, HF endpoint…)
    apiKeyEnv: { type: String, default: "" }, // env var NAME holding the key, e.g. ELEVENLABS_API_KEY
    language: { type: String, default: "" }, // e.g. en
    prompt: { type: String, default: "" }, // optional transcription prompt / instruction
    options: { type: Schema.Types.Mixed, default: {} }, // provider-specific extra params
    notes: { type: String, default: "" },
  },
  { timestamps: true }
);

const DatasetSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    language: { type: String, default: "en" },
    sampleCount: { type: Number, default: 0 },
    totalDurationSec: { type: Number, default: 0 },
  },
  { timestamps: true }
);

/** One audio clip + its reference transcript. */
const SampleSchema = new Schema(
  {
    datasetId: { type: Schema.Types.ObjectId, ref: "Dataset", required: true, index: true },
    name: { type: String, required: true }, // original filename
    audioKey: { type: String, required: true }, // blob key
    mimeType: { type: String, default: "audio/mpeg" },
    sizeBytes: { type: Number, default: 0 },
    durationSec: { type: Number, default: 0 },
    reference: { type: String, default: "" },
    source: { type: String, enum: ["file", "text", "json", "form"], default: "file" },
    // Annotated clinical entities in `reference` (char spans), used for CTER.
    findings: {
      type: [new Schema({ text: String, label: String, spans: [[Number]] }, { _id: false })],
      default: undefined,
    },
  },
  { timestamps: true }
);

const ModelSummarySchema = new Schema(
  {
    modelId: { type: Schema.Types.ObjectId, ref: "AsrModel" },
    modelName: String,
    samples: Number,
    errorCount: Number,
    wer: Number, // corpus-level, 0..1
    cer: Number,
    cter: Number, // clinical term error rate: term errors / clinical term occurrences in references
    termCount: Number,
    cterByLabel: { type: [{ _id: false, label: String, count: Number, errors: Number, cter: Number }], default: undefined },
    rtfx: Number, // total audio seconds / total transcription seconds
    avgLatencyMs: Number,
    totalAudioSec: Number,
    scoredSamples: Number,
  },
  { _id: false }
);

const RunSchema = new Schema(
  {
    name: { type: String, required: true },
    datasetId: { type: Schema.Types.ObjectId, ref: "Dataset", required: true },
    modelIds: [{ type: Schema.Types.ObjectId, ref: "AsrModel" }],
    status: {
      type: String,
      enum: ["queued", "running", "completed", "failed", "cancelled"],
      default: "queued",
    },
    concurrency: { type: Number, default: 2 },
    scorer: { type: String, enum: ["js", "python"], default: "python" },
    total: { type: Number, default: 0 },
    done: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    cancelRequested: { type: Boolean, default: false },
    error: { type: String, default: "" },
    summary: { type: [ModelSummarySchema], default: [] },
    startedAt: Date,
    finishedAt: Date,
  },
  { timestamps: true }
);

/** Output of one model on one sample. */
const ResultSchema = new Schema(
  {
    runId: { type: Schema.Types.ObjectId, ref: "Run", required: true, index: true },
    modelId: { type: Schema.Types.ObjectId, ref: "AsrModel", required: true },
    sampleId: { type: Schema.Types.ObjectId, ref: "Sample", required: true },
    hypothesis: { type: String, default: "" },
    reference: { type: String, default: "" },
    normReference: { type: String, default: "" },
    normHypothesis: { type: String, default: "" },
    wer: Number,
    cer: Number,
    substitutions: Number,
    deletions: Number,
    insertions: Number,
    refWords: Number,
    refChars: Number,
    charErrors: Number,
    termCount: Number, // clinical term occurrences in the normalized reference
    termErrors: Number,
    termByLabel: { type: [{ _id: false, label: String, count: Number, errors: Number }], default: undefined },
    missedTerms: { type: [Schema.Types.Mixed], default: undefined }, // { text, label, heard } (older results: plain strings)
    latencyMs: Number,
    timings: { type: Schema.Types.Mixed, default: undefined }, // per-phase ms, e.g. Augnito { decodeMs, uploadMs, processingMs, polls }
    durationSec: Number,
    error: { type: String, default: "" },
    raw: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
);
ResultSchema.index({ runId: 1, modelId: 1, sampleId: 1 }, { unique: true });

function model<T extends Schema>(name: string, schema: T) {
  // In dev, hot reload re-runs this file but mongoose keeps the old compiled model, which silently
  // drops fields added since (e.g. findings). Rebuild it so the current schema is always used.
  if (process.env.NODE_ENV !== "production" && mongoose.models[name]) mongoose.deleteModel(name);
  return (mongoose.models[name] as Model<InferSchemaType<T>>) || mongoose.model(name, schema);
}

export const AsrModel = model("AsrModel", AsrModelSchema);
export const Dataset = model("Dataset", DatasetSchema);
export const Sample = model("Sample", SampleSchema);
export const Run = model("Run", RunSchema);
export const Result = model("Result", ResultSchema);

export type AsrModelDoc = InferSchemaType<typeof AsrModelSchema> & { _id: mongoose.Types.ObjectId };
export type SampleDoc = InferSchemaType<typeof SampleSchema> & { _id: mongoose.Types.ObjectId };
