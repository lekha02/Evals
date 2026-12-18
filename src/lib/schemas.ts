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
    source: { type: String, enum: ["file", "text", "json", "form", "scenario"], default: "file" },
    scenarioId: { type: Schema.Types.ObjectId, ref: "Scenario", default: undefined }, // set for generated scenarios (src/lib/scenarios.ts)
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
    // LLM judge (src/lib/judge.ts)
    judgedSamples: Number,
    judgeScore: Number, // mean 0–100 meaning-fidelity score
    jwer: Number, // judged WER: edits the judge calls real errors ÷ reference words
    meaningPreserved: Number, // share of judged samples whose meaning was preserved, 0..1
    judgeMinor: Number,
    judgeMajor: Number,
    judgeCritical: Number,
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
    judge: { type: Boolean, default: false }, // run the LLM judge automatically after scoring
    judgeStatus: { type: String, enum: ["idle", "running", "done", "failed"], default: "idle" },
    judgeDone: { type: Number, default: 0 },
    judgeTotal: { type: Number, default: 0 },
    judgeFailed: { type: Number, default: 0 },
    judgeError: { type: String, default: "" },
    // Form fill (src/lib/formfill.ts): LLM fills each scenario's form from the transcripts.
    formFill: { type: Boolean, default: false }, // run it automatically after scoring
    formFillStatus: { type: String, enum: ["idle", "running", "done", "failed"], default: "idle" },
    formFillDone: { type: Number, default: 0 },
    formFillTotal: { type: Number, default: 0 },
    formFillFailed: { type: Number, default: 0 },
    formFillError: { type: String, default: "" },
    formFillModel: { type: String, default: "" }, // fill model of the current/last form-fill pass
    total: { type: Number, default: 0 },
    done: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    cancelRequested: { type: Boolean, default: false },
    error: { type: String, default: "" },
    summary: { type: [ModelSummarySchema], default: [] },
    startedAt: Date,
    finishedAt: Date,
    heartbeatAt: Date, // written every few seconds while a server works on this run (src/lib/liveness.ts)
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
    judge: { type: Schema.Types.Mixed, default: undefined }, // JudgeResult from src/lib/judge.ts
    judgeError: { type: String, default: "" },
    formFill: { type: Schema.Types.Mixed, default: undefined }, // FormFillResult from src/lib/formfill.ts
    formFillError: { type: String, default: "" },
    // Per fill model (keys: modelKey(model), e.g. gpt-6_2-sol): full fill, light counts for summaries, last error.
    formFillBy: { type: Schema.Types.Mixed, default: undefined },
    formFillLite: { type: Schema.Types.Mixed, default: undefined },
    formFillErrorBy: { type: Schema.Types.Mixed, default: undefined },
    latencyMs: Number,
    timings: { type: Schema.Types.Mixed, default: undefined }, // per-phase ms, e.g. Augnito { decodeMs, uploadMs, processingMs, polls }
    durationSec: Number,
    error: { type: String, default: "" },
    raw: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
);
ResultSchema.index({ runId: 1, modelId: 1, sampleId: 1 }, { unique: true });

/** A form whose fields get autofilled from a conversation. See src/lib/forms.ts for the field shape. */
const FormTemplateSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    fields: { type: [Schema.Types.Mixed], default: [] }, // FormField[]
  },
  { timestamps: true }
);

/**
 * A generated test scenario: conversation transcript (from an LLM) → audio (ElevenLabs TTS) →
 * a Sample in a dataset, plus the ground truth for the form fill. See src/lib/scenarios.ts.
 */
const ScenarioSchema = new Schema(
  {
    name: { type: String, required: true },
    formTemplateId: { type: Schema.Types.ObjectId, ref: "FormTemplate", required: true },
    datasetId: { type: Schema.Types.ObjectId, ref: "Dataset", required: true, index: true },
    sampleId: { type: Schema.Types.ObjectId, ref: "Sample", default: null },
    params: { type: Schema.Types.Mixed, default: {} }, // ScenarioParams
    status: { type: String, enum: ["queued", "generating", "annotating", "tts", "saving", "completed", "failed"], default: "queued" },
    error: { type: String, default: "" },
    warnings: { type: [String], default: [] },
    form: { type: Schema.Types.Mixed, default: null }, // snapshot of the form template's fields at generation time
    turns: { type: [new Schema({ speaker: String, text: String }, { _id: false })], default: [] },
    reference: { type: String, default: "" }, // spoken text only (no speaker labels): the ASR reference
    expected: { type: [Schema.Types.Mixed], default: [] }, // ExpectedField[]: ground truth per form field
    extras: { type: [Schema.Types.Mixed], default: [] }, // ExtraInfo[]: info in the conversation that no field captures
    findings: { type: [Schema.Types.Mixed], default: [] }, // Finding[] (clinical terms with char spans), for CTER
    durationSec: { type: Number, default: 0 },
    generationModel: { type: String, default: "" },
    ttsModel: { type: String, default: "" },
    refFill: { type: Schema.Types.Mixed, default: undefined }, // FormFillResult on the reference transcript: expected values for scenarios without ground truth
    // Golden-transcript fill (src/lib/goldenFill.ts), per fill model (keys: modelKey(model)): the form filled from `reference`, graded.
    goldenFillBy: { type: Schema.Types.Mixed, default: undefined },
    goldenFillLite: { type: Schema.Types.Mixed, default: undefined }, // light counts per fill model, for the dashboard
    goldenFillErrorBy: { type: Schema.Types.Mixed, default: undefined },
  },
  { timestamps: true }
);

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
export const FormTemplate = model("FormTemplate", FormTemplateSchema);
export const Scenario = model("Scenario", ScenarioSchema);

export type AsrModelDoc = InferSchemaType<typeof AsrModelSchema> & { _id: mongoose.Types.ObjectId };
export type SampleDoc = InferSchemaType<typeof SampleSchema> & { _id: mongoose.Types.ObjectId };
