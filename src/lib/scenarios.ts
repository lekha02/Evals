/**
 * End-to-end test scenario generation:
 *
 *   1. plan     pick which form fields the conversation fills (coverage %) — the rest must stay unmentioned
 *   2. generate an OpenAI model writes a 5–10 minute clinical conversation plus its ground truth:
 *               expected value + verbatim evidence for each planned field, extra info no field captures,
 *               and the clinical terms spoken (→ CTER findings with char spans)
 *   3. validate evidence quotes must appear in the transcript, planned fields must be returned,
 *               clinical terms are located in the reference (char spans)
 *   4. tts      the chosen TTS provider (ElevenLabs, Fish Audio Drama 3, Azure AI Speech) voices each turn (Speaker 1, 2, … by order of appearance) → one 16 kHz WAV
 *   5. save     the WAV + reference transcript + findings become a Sample in the chosen dataset, so a
 *               normal run gives WER/CER/CTER/LLM judge, and the form fill (src/lib/formfill.ts) uses
 *               the ground truth stored on the Scenario.
 */
import { randomUUID } from "crypto";
import { Types } from "mongoose";
import { refreshDatasetStats } from "./datasets";
import type { Finding } from "./findings";
import { conditionMet, conformValue, fieldInstruction, isListType, type FieldValue, type FormField } from "./forms";
import { chatJson, llmConfig, llmConfigError } from "./llm";
import { pool } from "./pool";
import { Dataset, FormTemplate, Sample, Scenario } from "./schemas";
import { deleteObject, putObject } from "./storage";
import { synthesizeConversation, toVoiceList, TTS_PROVIDERS, ttsDefaults, ttsLabel, type TtsProvider, type Turn, type Voices } from "./tts";

export const CHALLENGES = {
  corrections: "the patient corrects at least two facts mid-conversation (e.g. 'three days… no, actually five days'); ground truth = the corrected value",
  negations: "several clinically relevant negatives ('no chest pain', 'not allergic to anything else')",
  numbers: "many numbers: vitals, doses, durations, dates, lab values said naturally",
  drug_names: "brand and generic drug names, including ones that sound alike",
  small_talk: "a little small talk and filler (greetings, weather, waiting time) that is not clinical",
  attendant: "a family member/attendant who answers some questions for the patient",
} as const;
export type Challenge = keyof typeof CHALLENGES;

export const TERM_LABELS = ["clinical_findings", "drugs", "advices", "investigations", "diagnosis", "vitals", "procedures"] as const;

export type ScenarioParams = {
  targetMinutes: number; // 5–10
  coverage: number; // 0..1 share of fields the conversation fills
  extrasCount: number; // facts outside the form
  setting: string; // e.g. "General medicine OPD in India"
  language: string; // e.g. "en"
  notes: string; // free-text instructions for the writer
  challenges: Challenge[];
  voices: Voices;
  ttsModel: string;
  ttsProvider?: TtsProvider; // missing on older scenarios = elevenlabs
  pauseMs: number;
  scope?: "all" | "scribe"; // which form fields are in the test: all fillable ones, or only scribe-eligible ones
  source?: "generated" | "provided"; // provided = the tester's own transcript, annotated by the LLM
  providedValues?: Record<string, unknown>; // tester's ground truth (fieldId → value); overrides the annotation
  annotate?: boolean; // provided transcripts: have the LLM write the ground truth (off = audio only)
  linked?: boolean; // made from an uploaded sample (its own audio): never re-voiced or deleted with the scenario
  ownFindings?: boolean; // clinical findings came from the tester: annotation never replaces them
  // Set per scenario:
  fillKeys?: string[];
  seed?: string;
};

export type ExpectedField = { key: string; value: FieldValue; evidence: string[] };
export type ExtraInfo = { text: string; category: string };

const ICU_SEEDS = [
  "septic shock from community-acquired pneumonia", "diabetic ketoacidosis", "COPD exacerbation with type 2 respiratory failure",
  "post-operative monitoring after emergency laparotomy", "acute ischaemic stroke after thrombolysis", "upper GI bleed with hypotension",
  "head injury after a road traffic accident", "anterior wall MI after primary PCI", "severe dengue with plasma leakage",
  "acute kidney injury with hyperkalaemia", "status epilepticus", "organophosphate poisoning", "acute pancreatitis",
  "post-partum haemorrhage", "decompensated heart failure on NIV", "urosepsis in an elderly diabetic",
];
const OPD_SEEDS = [
  "fever with cough", "acute gastroenteritis", "uncontrolled type 2 diabetes follow-up", "hypertension review",
  "lower back pain", "migraine-type headache", "urinary tract infection", "skin rash with itching",
  "knee pain in an older adult", "asthma exacerbation", "thyroid follow-up", "acid reflux and dyspepsia",
  "sore throat and ear pain", "chest discomfort on exertion", "anaemia and fatigue", "anxiety with poor sleep",
];

const pick = <T,>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)];

/** Case types that fit the form: ICU/ward/admission/nursing forms get acute inpatient cases. */
export function caseSeedsFor(context: string) {
  return /icu|intensiv|critical|admission|ward|nurs|handover|inpatient|emergenc/i.test(context) ? ICU_SEEDS : OPD_SEEDS;
}

/** Fields in a test: all fillable ones, or only scribe-eligible ones (plus the fields their conditions depend on). */
export function scopeFields(fields: FormField[], scope: ScenarioParams["scope"]) {
  if (scope !== "scribe") return fields;
  const keep = new Set(fields.filter((f) => f.scribeEligible).map((f) => f.key));
  for (const f of fields) if (keep.has(f.key) && f.dependsOn) keep.add(f.dependsOn.key);
  return fields.filter((f) => keep.has(f.key));
}

/** Choose the fields to fill: all required ones, then a random share of the rest. */
export function planFields(fields: FormField[], coverage: number) {
  const required = fields.filter((f) => f.required);
  const rest = fields.filter((f) => !f.required).sort(() => Math.random() - 0.5);
  const n = Math.max(required.length, Math.round(fields.length * Math.min(1, Math.max(0, coverage))));
  const fill = new Set([...required, ...rest.slice(0, n - required.length)].map((f) => f.key));
  // A conditional field can only be filled if the field it depends on is filled too.
  for (const f of fields) if (fill.has(f.key) && f.dependsOn) fill.add(f.dependsOn.key);
  return fields.filter((f) => fill.has(f.key)).map((f) => f.key);
}

const SYSTEM = `You write realistic, natural spoken clinical conversations (consultations, ICU admissions, nursing admission assessments, handovers between clinicians, family discussions) that are used as test data for speech recognition and for automatic form filling. You also produce the exact ground truth for them.
Rules:
- Choose who speaks from the form and setting (doctors, nurses, patient, relatives…). In ICU/handover settings the patient may be unable to talk.
- speaker: a short label per PERSON, e.g. "Doctor", "Nurse", "Patient", "Wife", "Transferring doctor". Use exactly the same label every time the same person speaks, and a different label for each different person.
- Write only what is spoken aloud. No stage directions, no sound effects, no speaker names inside the text, no markdown, no bullet points. Spell out nothing unusual: write numbers and units the way a transcript would show them (e.g. "650 milligrams", "130 by 85").
- The conversation MUST contain information for every field in FILL, stated clearly enough that a careful listener could fill the field. It MUST NOT mention or hint at any field in DO_NOT_FILL (not even to say it is unknown or normal).
- For each FILL field return the final value a perfect form-filler would enter, plus one or more evidence quotes copied VERBATIM (exact characters) from the turns.
- Respect each field's constraints: select fields use exactly one of the listed option values; numbers are within the given range, as digits without the unit; boolean fields are "yes" or "no". A field marked "Only applies when…" requires the conversation to make that condition true.
- "extras": facts that are spoken in the conversation, are clinically or administratively useful, but fit NONE of the form's fields. Include exactly the requested number of such facts in the conversation.
- "clinical_terms": every clinical term as it is spoken: symptoms and findings (clinical_findings), drug names with strength (drugs), advice given (advices), tests (investigations), diagnoses (diagnosis), measured vitals with their values (vitals), procedures (procedures). Copy each term VERBATIM from the turns, as short as possible (1–6 words). List a term once even if it is said several times.`;

function schema(fillKeys: string[]) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["title", "turns", "expected", "extras", "clinical_terms"],
    properties: {
      title: { type: "string" },
      turns: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["speaker", "text"],
          properties: { speaker: { type: "string" }, text: { type: "string" } },
        },
      },
      expected: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["key", "values", "evidence"],
          properties: {
            key: { type: "string", enum: fillKeys.length ? fillKeys : ["_none"] },
            values: { type: "array", items: { type: "string" }, description: "one item for single-value fields; one item per entry for list fields" },
            evidence: { type: "array", items: { type: "string" } },
          },
        },
      },
      extras: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text", "category"],
          properties: { text: { type: "string" }, category: { type: "string" } },
        },
      },
      clinical_terms: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text", "label"],
          properties: { text: { type: "string" }, label: { type: "string", enum: TERM_LABELS } },
        },
      },
    },
  };
}

type GenOut = {
  title: string;
  turns: Turn[];
  expected: { key: string; values: string[]; evidence: string[] }[];
  extras: ExtraInfo[];
  clinical_terms: { text: string; label: string }[];
};

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const words = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);

/** All char spans of `term` in `text` (case-insensitive, on word boundaries). */
export function findSpans(text: string, term: string): [number, number][] {
  const t = term.trim();
  if (!t) return [];
  const esc = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "giu");
  return [...text.matchAll(re)].map((m) => [m.index!, m.index! + m[0].length]);
}

export const scenarioLlm = () => llmConfig("SCENARIO", "gpt-4.1");

/** Steps 1–3: write the conversation and its ground truth. Pure apart from the LLM call. */
export async function generateConversation(fields: FormField[], p: ScenarioParams, formName = "") {
  const fillKeys = p.fillKeys ?? planFields(fields, p.coverage);
  const fill = fields.filter((f) => fillKeys.includes(f.key));
  const skip = fields.filter((f) => !fillKeys.includes(f.key));
  const targetWords = Math.round(p.targetMinutes * 140);
  const user = [
    `FORM: ${formName || "clinical form"}`,
    `SETTING: ${p.setting || "Infer the clinical setting and the people talking from the form (e.g. a nurse admission assessment is mostly the admitting nurse with the transferring nurse/doctor and the patient or family)."}`,
    `CASE: ${p.seed || pick(caseSeedsFor(`${formName} ${p.setting}`))} (invent a fresh patient: name, age, gender, details)`,
    `LANGUAGE: ${p.language || "en"}`,
    `SPEAKERS: at most ${Math.max(2, toVoiceList(p.voices).length || ttsDefaults().voices.length)} different people talk (one voice each).`,
    `LENGTH: about ${targetWords} spoken words in total (${p.targetMinutes} minutes of audio), roughly ${Math.round(p.targetMinutes * 11)} turns. This length is a hard requirement: keep the consultation going with natural history-taking, examination talk and explanation until you reach it.`,
    `FILL (${fill.length} fields — every one must be answerable from the conversation):\n${fill.map((f) => `- ${fieldInstruction(f, fields)}`).join("\n") || "(none)"}`,
    `DO_NOT_FILL (${skip.length} fields — never mention):\n${skip.map((f) => `- ${f.key} — ${f.label}`).join("\n") || "(none)"}`,
    `EXTRAS: include exactly ${p.extrasCount} useful facts that fit no field above (e.g. occupation, who accompanies the patient, belongings, religious or diet preferences, insurance, a pending family decision).`,
    p.challenges.length ? `MAKE IT CHALLENGING:\n${p.challenges.map((c) => `- ${CHALLENGES[c]}`).join("\n")}` : "",
    p.notes?.trim() ? `EXTRA INSTRUCTIONS FROM THE TESTER:\n${p.notes.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const cfg = scenarioLlm();
  const out = await chatJson<GenOut>(cfg, { system: SYSTEM, user, schemaName: "scenario", schema: schema(fillKeys), temperature: 0.9, timeoutMs: 10 * 60_000 });

  const warnings: string[] = [];
  const turns = out.turns.map((t) => ({ speaker: t.speaker, text: t.text.replace(/\s+/g, " ").trim() })).filter((t) => t.text);
  const wc = words(turns.map((t) => t.text).join(" "));
  if (wc < targetWords * 0.7) warnings.push(`Conversation is ${wc} words, below the ~${targetWords} target: audio will be shorter than ${p.targetMinutes} min.`);
  const gt = buildGroundTruth(fields, turns, out, fillKeys, warnings);
  return { title: out.title, turns, ...gt, warnings, fillKeys, model: cfg.model };
}

/**
 * Turn the LLM's ground truth into validated expected values + CTER findings.
 * `planned`: keys that must have a value (generation); null = whatever the LLM found (annotation).
 */
function buildGroundTruth(fields: FormField[], turns: Turn[], out: Omit<GenOut, "turns" | "title">, planned: string[] | null, warnings: string[]) {
  const reference = turns.map((t) => t.text).join("\n");
  const normRef = norm(reference);
  const fillKeys = planned ?? fields.map((f) => f.key);
  const byKey = new Map(out.expected.filter((e) => fillKeys.includes(e.key)).map((e) => [e.key, e]));
  const expected: ExpectedField[] = fields.map((f) => {
    const e = byKey.get(f.key);
    if (!fillKeys.includes(f.key)) return { key: f.key, value: null, evidence: [] };
    const vals = (e?.values ?? []).map((v) => v.trim()).filter(Boolean);
    if (!e || !vals.length) {
      if (planned) warnings.push(`Planned field "${f.key}" came back without a value; it is treated as unfilled. Check the transcript.`);
      return { key: f.key, value: null, evidence: [] };
    }
    const missingEvidence = e.evidence.filter((q) => q.trim() && !normRef.includes(norm(q)));
    if (missingEvidence.length) warnings.push(`Field "${f.key}": evidence not found verbatim in the transcript: "${missingEvidence[0].slice(0, 80)}"`);
    const value = conformValue(f, isListType(f.type) ? vals : vals.join("; "), warnings);
    return { key: f.key, value, evidence: e.evidence };
  });
  // Conditional fields: the value of the field they depend on must make them visible.
  const valueOf = new Map(expected.map((e) => [e.key, e.value]));
  for (const f of fields) {
    if (!f.dependsOn || valueOf.get(f.key) == null) continue;
    if (!conditionMet(f.dependsOn, valueOf.get(f.dependsOn.key) ?? null))
      warnings.push(`Field "${f.key}" is filled but its condition (${f.dependsOn.key} ${f.dependsOn.operator} ${String(f.dependsOn.value)}) isn't met by the ground truth.`);
  }

  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const t of out.clinical_terms) {
    const k = `${t.label}|${t.text.toLowerCase().trim()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const spans = findSpans(reference, t.text);
    if (!spans.length) {
      warnings.push(`Clinical term "${t.text}" isn't in the transcript verbatim; left out of CTER.`);
      continue;
    }
    findings.push({ text: reference.slice(spans[0][0], spans[0][1]), label: t.label, spans });
  }
  return { reference, expected, extras: out.extras ?? [], findings };
}

const ANNOTATE_SYSTEM = `You annotate a real clinical conversation transcript to create the ground truth for testing an automatic form filler and a speech recognizer.
- For EVERY form field: the value a careful clinician would enter from this conversation alone, or values = [] if the conversation doesn't state it. Never guess or use outside knowledge.
- Follow each field's instructions and constraints (option values, units, ranges, yes/no, conditions). If a fact is corrected later, use the corrected value.
- evidence: one or more quotes copied VERBATIM from the transcript that support the value ([] when empty).
- extras: clinically or administratively useful facts in the conversation that fit NONE of the fields (no small talk).
- clinical_terms: every clinical term as spoken: symptoms and findings (clinical_findings), drug names with strength (drugs), advice (advices), tests (investigations), diagnoses (diagnosis), measured vitals with values (vitals), procedures (procedures). Copy VERBATIM, 1–6 words, each once.
- title: a short case title, e.g. "Septic shock admission – 64M".`;

/** Ground truth for a transcript the tester provided: LLM annotation, overridden by any values they gave. */
export async function annotateTranscript(fields: FormField[], turns: Turn[], opts: { formName?: string; providedValues?: Record<string, unknown> } = {}) {
  const keys = fields.map((f) => f.key);
  const cfg = scenarioLlm();
  const sch = schema(keys);
  delete (sch.properties as Record<string, unknown>).turns;
  sch.required = sch.required.filter((k) => k !== "turns");
  const user = [
    `FORM: ${opts.formName || "clinical form"}`,
    `FORM FIELDS:\n${fields.map((f) => `- ${fieldInstruction(f, fields)}`).join("\n")}`,
    `TRANSCRIPT (speaker: text):\n${turns.map((t) => `${t.speaker}: ${t.text}`).join("\n")}`,
  ].join("\n\n");
  const out = await chatJson<Omit<GenOut, "turns">>(cfg, { system: ANNOTATE_SYSTEM, user, schemaName: "annotation", schema: sch, temperature: 0, timeoutMs: 10 * 60_000 });
  const warnings: string[] = [];
  const gt = buildGroundTruth(fields, turns, out, null, warnings);
  if (opts.providedValues) gt.expected = applyValues(fields, gt.expected, opts.providedValues, warnings);
  warnings.unshift(
    opts.providedValues
      ? "Ground truth: your values where given, LLM annotation for the other fields. Review it before trusting scores."
      : "Ground truth was annotated by the LLM from your transcript. Review and correct it (Edit ground truth) before trusting scores."
  );
  return { title: out.title, ...gt, warnings, model: cfg.model };
}

/** Override expected values with tester-provided ones (fieldId → value; null/"" = must stay empty). */
export function applyValues(fields: FormField[], expected: ExpectedField[], values: Record<string, unknown>, warnings: string[]): ExpectedField[] {
  const known = new Set(fields.map((f) => f.key));
  const unknown = Object.keys(values).filter((k) => !known.has(k));
  if (unknown.length) warnings.push(`Ignored values for fields that aren't in this form: ${unknown.join(", ")}`);
  return expected.map((e) => {
    if (!(e.key in values)) return e;
    const f = fields.find((x) => x.key === e.key)!;
    const v = values[e.key];
    const list = Array.isArray(v)
      ? v.map((x) => String(x).trim()).filter(Boolean)
      : v == null || v === "" || (v === false && f.type !== "boolean")
        ? []
        : [String(v).trim()];
    if (!list.length) return { key: e.key, value: null, evidence: [] };
    const value = conformValue(f, isListType(f.type) ? list : list.join("; "), warnings);
    const same = JSON.stringify(value) === JSON.stringify(e.value);
    return { key: e.key, value, evidence: same ? e.evidence : [] };
  });
}

// ── background execution ────────────────────────────────────────────────────

const g = globalThis as unknown as { __activeScenarios?: Set<string> };
const active: Set<string> = (g.__activeScenarios ??= new Set());
export const isScenarioActive = (id: string) => active.has(id);

export function scenarioConfigError() {
  // TTS keys are checked per provider when scenarios are created (and again when they are voiced).
  return llmConfigError(scenarioLlm(), "Scenario generation");
}

/** Run (or resume) scenarios in the background, `concurrency` at a time. */
export function startScenarios(ids: string[], concurrency = 2) {
  const todo = ids.filter((id) => !active.has(id));
  todo.forEach((id) => active.add(id));
  pool(todo, concurrency, async (id) => {
    try {
      await executeScenario(id);
    } catch (e) {
      console.error(`[scenario ${id}]`, e);
      await Scenario.updateOne({ _id: id }, { status: "failed", error: String((e as Error)?.message || e).slice(0, 2000) }).catch(() => {});
    } finally {
      active.delete(id);
    }
  }).catch((e) => console.error("[scenarios]", e));
}

async function executeScenario(id: string) {
  const sc = await Scenario.findById(id);
  if (!sc) return;
  if (sc.status === "completed" && sc.sampleId) return;
  const params = sc.params as ScenarioParams;
  let fields = (sc.form as { fields?: FormField[] } | null)?.fields;
  if (!fields?.length) {
    const form = await FormTemplate.findById(sc.formTemplateId).lean();
    if (!form) throw new Error("Form template not found");
    fields = form.fields as FormField[];
    await Scenario.updateOne({ _id: id }, { form: { name: form.name, fields } });
  }
  await Scenario.updateOne({ _id: id }, { error: "" });

  // Provided transcript (or a re-annotation): ground truth comes from the LLM annotation + tester values.
  // (Audio-only provided transcripts skip this: runs then score against the reference-transcript form fill.)
  if (sc.turns?.length && !sc.expected?.length && params.source === "provided" && params.annotate) {
    await Scenario.updateOne({ _id: id }, { status: "annotating" });
    const ann = await annotateTranscript(fields, sc.turns as Turn[], { formName: (sc.form as { name?: string } | null)?.name, providedValues: params.providedValues });
    await Scenario.updateOne(
      { _id: id },
      {
        ...(sc.name.startsWith("Transcript #") && ann.title ? { name: ann.title } : {}),
        reference: ann.reference,
        expected: ann.expected,
        extras: ann.extras,
        ...(params.ownFindings ? {} : { findings: ann.findings }),
        warnings: [...ann.warnings, ...(sc.warnings ?? []).filter((w: string) => w.startsWith("Clinical findings"))],
        generationModel: ann.model,
      }
    );
    // Re-annotation of a transcript that already has audio: keep the audio, refresh the sample's CTER terms.
    if (sc.sampleId && (await Sample.exists({ _id: sc.sampleId }))) {
      const own = params.linked || params.ownFindings ? ((await Sample.findById(sc.sampleId, { findings: 1 }).lean())?.findings as Finding[] | undefined) : undefined;
      if (own?.length) {
        // Uploaded sample with its own clinical findings: keep them (they're the CTER reference), keep its text.
        await Scenario.updateOne({ _id: id }, { findings: own });
      } else
        await Sample.updateOne({ _id: sc.sampleId }, ann.findings.length ? { reference: ann.reference, findings: ann.findings } : { reference: ann.reference, $unset: { findings: 1 } });
      await Scenario.updateOne({ _id: id }, { status: "completed", error: "" });
      return;
    }
  }
  // Resume: keep an already generated conversation (TTS failures don't cost a new generation).
  if (!sc.turns?.length) {
    await Scenario.updateOne({ _id: id }, { status: "generating" });
    const gen = await generateConversation(fields, params, (sc.form as { name?: string } | null)?.name ?? "");
    await Scenario.updateOne(
      { _id: id },
      {
        name: gen.title ? `${gen.title}` : sc.name,
        turns: gen.turns,
        reference: gen.reference,
        expected: gen.expected,
        extras: gen.extras,
        findings: gen.findings,
        warnings: gen.warnings,
        generationModel: gen.model,
        params: { ...params, fillKeys: gen.fillKeys },
      }
    );
  }
  const cur = (await Scenario.findById(id).lean())!;

  await Scenario.updateOne({ _id: id }, { status: "tts" });
  const provider = params.ttsProvider ?? "elevenlabs";
  const ttsDef = ttsDefaults(provider);
  const ttsModel = params.ttsModel || ttsDef.model;
  const { wav, durationSec } = await synthesizeConversation(cur.turns as Turn[], {
    provider,
    voices: toVoiceList(params.voices).length ? toVoiceList(params.voices) : ttsDef.voices,
    model: ttsModel,
    languageCode: params.language,
    pauseMs: params.pauseMs,
  });

  await Scenario.updateOne({ _id: id }, { status: "saving", durationSec, ttsModel: ttsLabel(provider, ttsModel) });
  const slug = (cur.name || "scenario").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "scenario";
  const filename = `${slug}-${String(id).slice(-6)}.wav`;
  const audioKey = await putObject(`datasets/${cur.datasetId}/${randomUUID()}-${filename}`, wav, "audio/wav");
  // Replace an earlier sample of this scenario (e.g. when re-voicing).
  if (cur.sampleId) await deleteSample(String(cur.sampleId));
  const sample = await Sample.create({
    datasetId: cur.datasetId,
    name: filename,
    audioKey,
    mimeType: "audio/wav",
    sizeBytes: wav.length,
    durationSec,
    reference: cur.reference,
    source: "scenario",
    scenarioId: cur._id,
    ...((cur.findings as Finding[])?.length ? { findings: cur.findings } : {}),
  });
  await refreshDatasetStats(String(cur.datasetId));
  await Scenario.updateOne({ _id: id }, { status: "completed", sampleId: sample._id, error: "" });
}

export async function deleteSample(sampleId: string) {
  const s = await Sample.findById(sampleId).lean();
  if (!s) return;
  await deleteObject(s.audioKey).catch(() => {});
  await Sample.deleteOne({ _id: s._id });
  await refreshDatasetStats(String(s.datasetId));
}

/** Create `count` scenarios for a form in a dataset (new or existing) and start them. */
export async function createScenarios(input: {
  formTemplateId: string;
  datasetId?: string;
  datasetName?: string;
  count: number;
  params: ScenarioParams;
  seeds?: string[];
  transcripts?: { name?: string; turns: Turn[]; values?: Record<string, unknown>; findings?: Finding[] }[]; // provided mode: one scenario each
}) {
  const form = await FormTemplate.findById(input.formTemplateId).lean();
  if (!form) throw new Error("Form template not found");
  let datasetId = input.datasetId;
  if (!datasetId) {
    const d = await Dataset.create({
      name: input.datasetName?.trim() || `${form.name} scenarios — ${new Date().toISOString().slice(0, 10)}`,
      description: `Generated conversations for the "${form.name}" form (${TTS_PROVIDERS[input.params.ttsProvider ?? "elevenlabs"]} TTS).`,
      language: input.params.language || "en",
    });
    datasetId = String(d._id);
  } else if (!(await Dataset.exists({ _id: datasetId }))) throw new Error("Dataset not found");

  const fields = scopeFields(form.fields as FormField[], input.params.scope);
  if (!fields.length) throw new Error("No fields in scope: this form has no scribe-eligible fields. Use all fillable fields.");
  const shuffled = [...caseSeedsFor(`${form.name} ${form.description} ${input.params.setting}`)].sort(() => Math.random() - 0.5);
  if (input.transcripts?.length) {
    const docs = await Scenario.insertMany(
      input.transcripts.map((t, i) => {
        const reference = t.turns.map((x) => x.text).join("\n");
        const vo = t.values && !input.params.annotate ? valuesOnly(fields, t.turns, t.values) : null;
        const own = t.findings?.length ? alignFindings(reference, t.findings) : null;
        return {
          name: t.name?.trim() || `Transcript #${i + 1}`,
          formTemplateId: form._id,
          datasetId: new Types.ObjectId(datasetId),
          form: { name: form.name, fields },
          turns: t.turns,
          reference,
          params: { ...input.params, source: "provided", ...(t.values ? { providedValues: t.values } : {}), ...(own ? { ownFindings: true } : {}) },
          // Values without annotation are the whole ground truth (fields left out = expected empty).
          ...(vo ? { expected: vo.expected } : {}),
          ...(own ? { findings: own.findings } : {}),
          warnings: [...(vo?.warnings ?? []), ...(own?.warnings ?? [])],
        };
      })
    );
    startScenarios(docs.map((d) => String(d._id)));
    return { datasetId, ids: docs.map((d) => String(d._id)) };
  }
  const docs = await Scenario.insertMany(
    Array.from({ length: input.count }, (_, i) => ({
      name: `${form.name} #${i + 1}`,
      formTemplateId: form._id,
      datasetId: new Types.ObjectId(datasetId),
      form: { name: form.name, fields },
      params: { ...input.params, seed: input.seeds?.[i] || input.params.seed || shuffled[i % shuffled.length] },
    }))
  );
  startScenarios(docs.map((d) => String(d._id)));
  return { datasetId, ids: docs.map((d) => String(d._id)) };
}

/**
 * Portable test fixture for one scenario (see docs/e2e-form-fill-test-spec.md): everything needed to
 * re-run the evaluation in another system, without this app's database.
 */
export function toFixture(sc: {
  _id: unknown; name: string; params?: unknown; form?: unknown; turns?: unknown; reference?: string; expected?: unknown;
  extras?: unknown; findings?: unknown; durationSec?: number; generationModel?: string; ttsModel?: string; sampleId?: unknown; warnings?: string[];
}) {
  const p = (sc.params ?? {}) as Partial<ScenarioParams>;
  return {
    fixture_version: 1,
    id: String(sc._id),
    name: sc.name,
    form: sc.form,
    conversation: { turns: sc.turns, reference_transcript: sc.reference },
    ground_truth: {
      fields: sc.expected,
      // Same shape as a form's "values" object: fieldId → value (only filled fields).
      values: Object.fromEntries(((sc.expected ?? []) as ExpectedField[]).filter((e) => e.value != null).map((e) => [e.key, e.value])),
      outside_form: sc.extras,
      clinical_terms: sc.findings,
    },
    audio: { sample_id: sc.sampleId ? String(sc.sampleId) : null, format: "wav pcm_s16le 16000 Hz mono", duration_sec: sc.durationSec },
    generation: { model: sc.generationModel, tts_model: sc.ttsModel, tts_provider: p.ttsProvider ?? "elevenlabs", case: p.seed, setting: p.setting, coverage: p.coverage, scope: p.scope ?? "all", challenges: p.challenges, voices: p.voices },
    warnings: sc.warnings ?? [],
  };
}

/** Replace a scenario's ground-truth values (Edit ground truth). Clears the cached reference form fill. */
export async function setScenarioValues(id: string, values: Record<string, unknown>) {
  const sc = await Scenario.findById(id).lean();
  if (!sc) throw new Error("Scenario not found");
  const fields = ((sc.form as { fields?: FormField[] } | null)?.fields ?? []) as FormField[];
  const warnings: string[] = [];
  const all = Object.fromEntries(fields.map((f) => [f.key, f.key in values ? values[f.key] : null]));
  const base = (sc.expected as ExpectedField[])?.length ? (sc.expected as ExpectedField[]) : emptyExpected(fields);
  const expected = applyValues(fields, base, all, warnings);
  const valueOf = new Map(expected.map((e) => [e.key, e.value]));
  for (const f of fields)
    if (f.dependsOn && valueOf.get(f.key) != null && !conditionMet(f.dependsOn, valueOf.get(f.dependsOn.key) ?? null))
      warnings.push(`Field "${f.key}" is filled but its condition (${f.dependsOn.key} ${f.dependsOn.operator} ${String(f.dependsOn.value)}) isn't met.`);
  await Scenario.updateOne({ _id: id }, { expected, warnings: ["Ground truth edited by hand.", ...warnings], $unset: { refFill: 1 } });
  return { expected, warnings };
}

const emptyExpected = (fields: FormField[]): ExpectedField[] => fields.map((f) => ({ key: f.key, value: null, evidence: [] }));

/** Ground truth made only from the tester's values (no LLM annotation). */
function valuesOnly(fields: FormField[], turns: Turn[], values: Record<string, unknown>) {
  const warnings: string[] = ["Ground truth = your values only; fields you left out are expected to stay empty."];
  const expected = applyValues(fields, emptyExpected(fields), values, warnings);
  return { expected, warnings };
}

/** Does this scenario have ground truth? Without it, runs score against the reference-transcript form fill. */
export const hasGroundTruth = (sc: { expected?: unknown[] }) => !!sc.expected?.length;


/**
 * Link a dataset's existing samples (uploaded audio + reference) to a form, so runs can form-fill them.
 * Each unlinked sample with a reference becomes an audio-only scenario: no TTS, no generation; the sample's
 * audio, reference and any uploaded clinical findings stay as they are. Ground truth can be added later
 * (Annotate / Edit ground truth); until then runs score against the reference-transcript fill.
 */
export async function linkSamplesToForm(datasetId: string, formTemplateId: string, scope: ScenarioParams["scope"] = "all") {
  const form = await FormTemplate.findById(formTemplateId).lean();
  if (!form) throw new Error("Form not found");
  const fields = scopeFields(form.fields as FormField[], scope);
  if (!fields.length) throw new Error("No fields in scope for this form");
  const samples = await Sample.find({ datasetId, scenarioId: null }, { name: 1, reference: 1, durationSec: 1, findings: 1, datasetId: 1 }).lean();
  const usable = samples.filter((s) => s.reference?.trim());
  for (const s of usable) {
    // One turn per line of the reference (speaker unknown). Not run through the transcript parser, which
    // would mistake lines like "Goals of care: …" for speaker labels.
    const turns = s.reference.split(/\r?\n/).map((t) => t.trim()).filter(Boolean).map((text) => ({ speaker: "Speaker 1", text }));
    const sc = await Scenario.create({
      name: s.name.replace(/\.[a-z0-9]{1,5}$/i, ""),
      formTemplateId: form._id,
      datasetId: s.datasetId,
      sampleId: s._id,
      form: { name: form.name, fields },
      turns,
      reference: s.reference,
      findings: (s.findings as Finding[] | undefined) ?? [],
      durationSec: s.durationSec,
      status: "completed",
      params: { source: "provided", linked: true, scope, annotate: false },
      warnings: ["Linked to an uploaded sample: audio and reference are as uploaded. No ground truth yet."],
    });
    await Sample.updateOne({ _id: s._id }, { scenarioId: sc._id });
  }
  return { linked: usable.length, skipped: samples.length - usable.length };
}

/**
 * Fit tester-provided clinical findings to the final reference transcript. Spans whose text matches the
 * reference are kept; terms whose spans don't (e.g. offsets counted on the raw text with speaker labels)
 * are located again by their text, at every occurrence. Terms not in the transcript are dropped.
 */
export function alignFindings(reference: string, findings: Finding[]) {
  const warnings: string[] = [];
  const out: Finding[] = [];
  let moved = 0;
  const missing: string[] = [];
  for (const f of findings) {
    const ok = (f.spans ?? []).filter(([a, b]) => reference.slice(a, b).toLowerCase() === f.text.toLowerCase());
    if (ok.length && ok.length === f.spans.length) {
      out.push({ text: f.text, label: f.label, spans: ok });
      continue;
    }
    const found = findSpans(reference, f.text);
    if (!found.length) {
      missing.push(f.text);
      continue;
    }
    if (f.spans?.length) moved++;
    out.push({ text: reference.slice(found[0][0], found[0][1]), label: f.label, spans: found });
  }
  if (moved) warnings.push(`Clinical findings: ${moved} term(s) had positions that didn't match the transcript (e.g. counted with speaker labels) and were located by their text instead.`);
  if (missing.length) warnings.push(`Clinical findings: ${missing.length} term(s) aren't in the transcript and were left out of CTER: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? "…" : ""}`);
  return { findings: out, warnings };
}

