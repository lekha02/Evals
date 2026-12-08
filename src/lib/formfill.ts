/**
 * Form fill evaluation (unstructured transcript → structured form), run on top of an ASR run.
 *
 * For every scenario sample (src/lib/scenarios.ts) and every ASR model's transcript:
 *   1. extract  an OpenAI model fills the form from the transcript. Each field is described by its
 *               intent (or its label if it has none). It also lists "other information": useful facts
 *               that fit no field.
 *   2. grade    each field vs the scenario's ground truth:
 *                 correct / partial / incorrect   both have a value (exact match after normalization,
 *                                                 otherwise an LLM grader decides)
 *                 missed                          expected a value, got none
 *                 hallucinated                    expected nothing, got a value
 *                 correct_empty                   expected nothing, got nothing
 *               and checks which ground-truth extras the fill captured.
 *   Scenarios without ground truth (audio-only transcripts) have nothing to grade against: for those only,
 *   the reference transcript is filled once and that fill is used as the expected values.
 *
 * Env: FORMFILL_MODEL (default gpt-4.1-mini), FORMFILL_API_KEY / FORMFILL_BASE_URL (fall back to the
 *      judge/OpenAI settings), FORMFILL_CONCURRENCY (default 4).
 */
import { Types } from "mongoose";
import { conformValue, fieldInstruction, isListType, type FieldValue, type FormField } from "./forms";
import { chatJson, llmConfig, llmConfigError } from "./llm";
import { pool } from "./pool";
import type { ExpectedField, ExtraInfo } from "./scenarios";
import { Result, Run, Sample, Scenario } from "./schemas";

export const FIELD_STATUSES = ["correct", "partial", "incorrect", "missed", "hallucinated", "correct_empty"] as const;
export type FieldStatus = (typeof FIELD_STATUSES)[number];

export type FieldOutcome = {
  key: string;
  label: string;
  expected: FieldValue;
  predicted: FieldValue;
  evidence: string;
  status: FieldStatus;
  score: number; // 1 correct/correct_empty, 0.5 partial, 0 otherwise
  note: string;
};

export type FormFillResult = {
  model: string;
  graderVersion?: number;
  at: Date;
  fields: FieldOutcome[];
  filled: string[]; // keys the fill gave a value
  unfilled: string[]; // keys the fill left empty
  otherInfo: ExtraInfo[]; // info the fill found outside the form
  extras: { text: string; category: string; captured: boolean }[]; // ground-truth extras and whether they were captured
  counts: Record<FieldStatus, number> & { total: number; expectedFilled: number; predictedFilled: number };
  precision: number | null; // score of filled fields ÷ fields filled
  recall: number | null; // score of expected fields ÷ fields expected
  f1: number | null;
  accuracy: number; // mean field score over all fields
  extrasRecall: number | null;
  // "scenario" = graded against the scenario's ground truth; "reference_fill" = the scenario has no ground
  // truth, so this was graded against the form fill of the reference transcript.
  groundTruth?: "scenario" | "reference_fill";
};

export const formFillLlm = () => llmConfig("FORMFILL", "gpt-4.1-mini");
export const formFillConfigError = () => llmConfigError(formFillLlm(), "Form fill");
const CONCURRENCY = () => Math.max(1, Number(process.env.FORMFILL_CONCURRENCY) || 4);

// ── 1. extraction ───────────────────────────────────────────────────────────

const EXTRACT_SYSTEM = `You fill a structured clinical form from the transcript of a clinical conversation (consultation, ICU or ward admission, nursing assessment, handover).
The transcript may come from speech recognition: it has no speaker labels and may contain recognition errors. Use context to interpret it, but never invent information.
Rules:
- Fill a field only if the conversation states the information. Otherwise leave it empty (values = []).
- Each field says what to look for (its intent). Follow it exactly.
- If something is corrected later in the conversation, use the final, corrected value.
- select fields: use exactly one of the listed option values. boolean fields: "yes" or "no". number fields: digits only, in the field's unit.
- A field marked "Only applies when…" stays empty unless that condition is true.
- list fields: one item per entry (e.g. one item per drug with its dose, frequency and duration).
- Other fields: one concise value (values has one item). Keep numbers and units as spoken.
- evidence: a short quote from the transcript that supports the value ("" if empty).
- other_information: every clinically or administratively useful fact in the conversation that NONE of the form's fields captures (skip greetings and small talk). One fact per item.`;

function extractSchema(keys: string[]) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["fields", "other_information"],
    properties: {
      fields: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["key", "values", "evidence"],
          properties: { key: { type: "string", enum: keys }, values: { type: "array", items: { type: "string" } }, evidence: { type: "string" } },
        },
      },
      other_information: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text", "category"],
          properties: { text: { type: "string" }, category: { type: "string" } },
        },
      },
    },
  };
}

type Extracted = { values: Map<string, { value: FieldValue; evidence: string }>; otherInfo: ExtraInfo[] };

/** Fill the form from a transcript. Exported so it can be reused outside runs (e.g. a CLI). */
export async function extractForm(fields: FormField[], transcript: string): Promise<Extracted> {
  const out = await chatJson<{ fields: { key: string; values: string[]; evidence: string }[]; other_information: ExtraInfo[] }>(formFillLlm(), {
    system: EXTRACT_SYSTEM,
    user: `FORM FIELDS:\n${fields.map((f) => `- ${fieldInstruction(f, fields)}`).join("\n")}\n\nTRANSCRIPT:\n${transcript}`,
    schemaName: "form_fill",
    schema: extractSchema(fields.map((f) => f.key)),
    temperature: 0,
  });
  const values = new Map<string, { value: FieldValue; evidence: string }>();
  for (const f of fields) {
    const got = out.fields.find((x) => x.key === f.key);
    const vals = (got?.values ?? []).map((v) => v.trim()).filter(Boolean);
    const raw: FieldValue = !vals.length ? null : isListType(f.type) ? vals : vals.join("; ");
    values.set(f.key, { value: conformValue(f, raw, []), evidence: got?.evidence ?? "" });
  }
  return { values, otherInfo: out.other_information ?? [] };
}

// ── 2. grading ──────────────────────────────────────────────────────────────

const normVal = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}/.]+/gu, " ").replace(/\s+/g, " ").trim();
const asList = (v: FieldValue) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const isEmpty = (v: FieldValue) => asList(v).every((x) => !x.trim());
export const showValue = (v: FieldValue) => (v == null ? "" : Array.isArray(v) ? v.join("; ") : v);

function exactMatch(a: FieldValue, b: FieldValue) {
  const x = asList(a).map(normVal).sort();
  const y = asList(b).map(normVal).sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** Bump when the grading prompt or rules change: cached reference-transcript fills are redone. */
export const GRADER_VERSION = 2;

const GRADE_SYSTEM = `You grade an automatic clinical form fill against the ground truth, one field at a time.
For each field you get:
- FIELD: what the field asks for (its intent), its type and any allowed options.
- SAID: verbatim quotes of what the conversation said for this field (may be absent).
- EXPECTED: the value a perfect form-filler would enter.
- PREDICTED: the value the automatic fill entered.

Grade only the CORE ANSWER: the information the FIELD asks for, as far as the conversation actually said it.

correct — PREDICTED gives the same core answer. These never make a field partial or incorrect:
  • Format, wording, synonyms, abbreviations, spelling, case, punctuation, word order, list order:
    "6:40 pm" = "18:40"; "3rd of December" = "2026-12-03"; "6 litres per minute" = "6 L/min"; "trolley" = "stretcher".
  • Parts of EXPECTED the conversation never said. EXPECTED is normalized and may add things nobody spoke
    (a year, a unit, a full name or title). If SAID has no year, a date without a year is correct. Judge against SAID.
  • Descriptive detail in EXPECTED beyond what the field asks for: accompanying equipment or origin in a "mode of arrival"
    field ("on his bed" = "on his bed from the ward with portable suction and oxygen"), the delivery device in a flow field
    ("6 L/min" = "6 L/min humidified via tracheostomy mask"), aggravating/relieving factors in a "pain location" field
    ("right upper abdomen under the ribs" = "right upper abdomen, worse on deep breathing"). Such detail belongs to other
    fields or notes; its absence here is not an error.
  • PREDICTED adds detail that is consistent with the conversation.
partial — part of what the field itself asks for is missing or wrong: a list misses or adds an item; a drug entry lacks
  its dose/frequency when the field asks for them; a field asking for two things (e.g. "date and time", "site and size")
  has only one; a person's name is incomplete or partly wrong.
incorrect — the core answer is wrong: a different number, dose, drug, side, date, time, person or diagnosis; a flipped
  negation or yes/no; a different option; unrelated content.

Grade each field on its own PREDICTED value only. Do not give or remove credit because of other fields or other information.
Be consistent: the same PREDICTED value for the same field always gets the same verdict.
note: under 15 words; for partial/incorrect name exactly what part of the core answer is missing or wrong.

Then, for each EXPECTED EXTRA fact, decide whether the prediction captured it anywhere (in OTHER INFORMATION or in any field value).`;

const GRADE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["fields", "extras"],
  properties: {
    fields: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "verdict", "note"],
        properties: { key: { type: "string" }, verdict: { type: "string", enum: ["correct", "partial", "incorrect"] }, note: { type: "string" } },
      },
    },
    extras: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "captured"],
        properties: { index: { type: "integer" }, captured: { type: "boolean" } },
      },
    },
  },
};

type Verdict = { verdict: "correct" | "partial" | "incorrect"; note: string };
/**
 * LLM verdicts shared across the transcripts of one form-fill pass, keyed by scenario + field + expected + predicted.
 * Two transcripts that fill a field with the same value then get the same verdict, instead of the grader
 * deciding again (and sometimes differently) for each model.
 */
export type GradeCache = Map<string, Promise<Verdict>>;

const gradeKey = (scope: string, key: string, e: FieldValue, p: FieldValue) =>
  [scope, key, asList(e).map(normVal).sort().join("|"), asList(p).map(normVal).sort().join("|")].join("\u0000");

export async function gradeForm(
  fields: FormField[],
  expected: ExpectedField[],
  ex: Extracted,
  extras: ExtraInfo[],
  cache?: { map: GradeCache; scope: string }
): Promise<FormFillResult> {
  const exp = new Map(expected.map((e) => [e.key, e]));
  const outcomes: FieldOutcome[] = fields.map((f) => {
    const e = exp.get(f.key)?.value ?? null;
    const p = ex.values.get(f.key) ?? { value: null, evidence: "" };
    const base = { key: f.key, label: f.label, expected: e, predicted: p.value, evidence: p.evidence, note: "" };
    if (isEmpty(e) && isEmpty(p.value)) return { ...base, status: "correct_empty", score: 1 };
    if (isEmpty(e)) return { ...base, status: "hallucinated", score: 0 };
    if (isEmpty(p.value)) return { ...base, status: "missed", score: 0 };
    if (exactMatch(e, p.value)) return { ...base, status: "correct", score: 1 };
    return { ...base, status: "incorrect", score: 0, note: "(grading…)" };
  });

  const pending = outcomes.filter((o) => o.note === "(grading…)");
  // Fields another transcript already sent (or is sending) to the grader with the same values reuse that verdict.
  const waits = new Map<string, Promise<Verdict>>();
  const own = new Map<string, { resolve: (v: Verdict) => void; reject: (e: unknown) => void; ck: string }>();
  for (const o of pending) {
    const ck = cache ? gradeKey(cache.scope, o.key, o.expected, o.predicted) : "";
    const hit = cache?.map.get(ck);
    if (hit) {
      waits.set(o.key, hit);
      continue;
    }
    let resolve!: (v: Verdict) => void, reject!: (e: unknown) => void;
    const pr = new Promise<Verdict>((a, b) => ((resolve = a), (reject = b)));
    pr.catch(() => {}); // rejection is handled by whoever awaits it
    cache?.map.set(ck, pr);
    own.set(o.key, { resolve, reject, ck });
    waits.set(o.key, pr);
  }
  const toGrade = pending.filter((o) => own.has(o.key));
  const fieldByKey = new Map(fields.map((f) => [f.key, f]));

  let extrasOut = extras.map((x) => ({ ...x, captured: false }));
  if (toGrade.length || extras.length) {
    const user = [
      toGrade.length
        ? `FIELDS:\n${toGrade
            .map((o) => {
              const said = (exp.get(o.key)?.evidence ?? []).filter((q) => q.trim());
              return [
                `- key=${o.key}`,
                `  FIELD: ${fieldInstruction(fieldByKey.get(o.key)!, fields)}`,
                said.length ? `  SAID: ${said.map((q) => `"${q}"`).join(" … ")}` : "",
                `  EXPECTED: ${showValue(o.expected)}`,
                `  PREDICTED: ${showValue(o.predicted)}`,
              ]
                .filter(Boolean)
                .join("\n");
            })
            .join("\n")}`
        : "FIELDS: (none)",
      `EXPECTED EXTRAS:\n${extras.map((x, i) => `${i}. ${x.text}`).join("\n") || "(none)"}`,
      `OTHER INFORMATION (predicted):\n${ex.otherInfo.map((x) => `- ${x.text}`).join("\n") || "(none)"}`,
      `ALL PREDICTED FIELD VALUES:\n${outcomes.filter((o) => !isEmpty(o.predicted)).map((o) => `- ${o.key}: ${showValue(o.predicted)}`).join("\n") || "(none)"}`,
    ].join("\n\n");
    try {
      const g = await chatJson<{ fields: { key: string; verdict: Verdict["verdict"]; note: string }[]; extras: { index: number; captured: boolean }[] }>(formFillLlm(), {
        system: GRADE_SYSTEM,
        user,
        schemaName: "form_fill_grade",
        schema: GRADE_SCHEMA,
        temperature: 0,
      });
      const byKey = new Map(g.fields.map((x) => [x.key, x]));
      for (const [key, d] of own) {
        const v = byKey.get(key);
        d.resolve(v ? { verdict: v.verdict, note: v.note } : { verdict: "incorrect", note: "(not graded)" });
      }
      const cap = new Set(g.extras.filter((x) => x.captured).map((x) => x.index));
      extrasOut = extras.map((x, i) => ({ ...x, captured: cap.has(i) }));
    } catch (e) {
      for (const d of own.values()) {
        cache?.map.delete(d.ck); // let a later transcript try again
        d.reject(e);
      }
      throw e;
    }
  }
  for (const o of pending) {
    const v = await waits.get(o.key)!;
    o.status = v.verdict;
    o.score = v.verdict === "correct" ? 1 : v.verdict === "partial" ? 0.5 : 0;
    o.note = v.note;
  }
  return summarize(outcomes, ex.otherInfo, extrasOut);
}

function summarize(fields: FieldOutcome[], otherInfo: ExtraInfo[], extras: FormFillResult["extras"]): FormFillResult {
  const counts = Object.fromEntries(FIELD_STATUSES.map((s) => [s, fields.filter((f) => f.status === s).length])) as Record<FieldStatus, number>;
  const expectedFilled = fields.filter((f) => !isEmpty(f.expected));
  const predictedFilled = fields.filter((f) => !isEmpty(f.predicted));
  const sum = (a: FieldOutcome[]) => a.reduce((s, f) => s + f.score, 0);
  const precision = predictedFilled.length ? sum(predictedFilled.filter((f) => !isEmpty(f.expected))) / predictedFilled.length : null;
  const recall = expectedFilled.length ? sum(expectedFilled) / expectedFilled.length : null;
  const f1 = precision != null && recall != null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return {
    model: formFillLlm().model,
    graderVersion: GRADER_VERSION,
    at: new Date(),
    fields,
    filled: predictedFilled.map((f) => f.key),
    unfilled: fields.filter((f) => isEmpty(f.predicted)).map((f) => f.key),
    otherInfo,
    extras,
    counts: { ...counts, total: fields.length, expectedFilled: expectedFilled.length, predictedFilled: predictedFilled.length },
    precision,
    recall,
    f1,
    accuracy: fields.length ? sum(fields) / fields.length : 0,
    extrasRecall: extras.length ? extras.filter((x) => x.captured).length / extras.length : null,
  };
}

/** Fill + grade one transcript against a scenario's ground truth. */
export async function evaluateTranscript(
  scenario: { form: { fields: FormField[] }; expected: ExpectedField[]; extras: ExtraInfo[] },
  transcript: string,
  cache?: { map: GradeCache; scope: string }
) {
  const fields = scenario.form.fields;
  return gradeForm(fields, scenario.expected, await extractForm(fields, transcript), scenario.extras, cache);
}

/** The scenario's ground truth, or (without one) the reference-transcript fill used as ground truth. */
export function truthFor(sc: ScenarioLean): { form: { fields: FormField[] }; expected: ExpectedField[]; extras: ExtraInfo[] } | null {
  if (sc.expected?.length) return sc;
  if (!sc.refFill?.fields) return null;
  return {
    form: sc.form,
    expected: sc.refFill.fields.map((f) => ({ key: f.key, value: f.predicted, evidence: f.evidence ? [f.evidence] : [] })),
    extras: sc.refFill.otherInfo ?? [],
  };
}

/** Scenarios without ground truth only: the reference transcript's fill, used as their expected values. */
export async function referenceFill(sc: ScenarioLean): Promise<FormFillResult> {
  const fields = sc.form.fields;
  const ex = await extractForm(fields, sc.reference);
  const asTruth: ExpectedField[] = fields.map((f) => ({ key: f.key, value: ex.values.get(f.key)?.value ?? null, evidence: [] }));
  return { ...(await gradeForm(fields, asTruth, ex, [])), groundTruth: "reference_fill" };
}

// ── 3. run over an ASR run ──────────────────────────────────────────────────

const g = globalThis as unknown as { __activeFormFills?: Set<string> };
const activeFills: Set<string> = (g.__activeFormFills ??= new Set());
export const isFormFilling = (runId: string) => activeFills.has(runId);

type ScenarioLean = { _id: Types.ObjectId; form: { fields: FormField[] }; expected: ExpectedField[]; extras: ExtraInfo[]; reference: string; refFill?: FormFillResult };

/**
 * Form-fill every successful transcript of a run whose sample came from a scenario.
 * `force` redoes transcripts (and baseline reference fills) that already have one.
 */
export async function formFillRun(runId: string, { force = false } = {}) {
  const cfgErr = formFillConfigError();
  if (cfgErr) throw new Error(cfgErr);
  if (activeFills.has(runId)) return;
  activeFills.add(runId);
  try {
    const run = await Run.findById(runId, { datasetId: 1 }).lean();
    if (!run) throw new Error("Run not found");
    const samples = await Sample.find({ datasetId: run.datasetId, scenarioId: { $ne: null } }, { scenarioId: 1 }).lean();
    if (!samples.length) throw new Error("This run's dataset has no generated scenarios, so there is no form ground truth. Generate scenarios on the Scenarios page.");
    const scenarioBySample = new Map(samples.map((s) => [String(s._id), String(s.scenarioId)]));
    const scenarios = (await Scenario.find({ _id: { $in: [...new Set(scenarioBySample.values())] } }).lean()) as unknown as ScenarioLean[];
    const scById = new Map(scenarios.map((s) => [String(s._id), s]));
    const model = formFillLlm().model;

    const filter: Record<string, unknown> = { runId: new Types.ObjectId(runId), error: "", sampleId: { $in: samples.map((s) => s._id) } };
    if (!force) filter["formFill.accuracy"] = { $exists: false };
    const todo = await Result.find(filter, { sampleId: 1, hypothesis: 1 }).lean();
    // Only scenarios without ground truth need the reference transcript filled (as their expected values).
    const refTodo = scenarios.filter((s) => s.form?.fields?.length && !s.expected?.length && (force || !s.refFill || s.refFill.model !== model));
    await Run.updateOne({ _id: runId }, { formFillStatus: "running", formFillDone: 0, formFillTotal: todo.length + refTodo.length, formFillFailed: 0, formFillError: "" });

    let firstErr = "";
    const fail = async (e: unknown) => {
      const msg = String((e as Error)?.message || e).slice(0, 1000);
      firstErr ||= msg;
      await Run.updateOne({ _id: runId }, { $inc: { formFillDone: 1, formFillFailed: 1 } });
      return msg;
    };
    // One verdict per (scenario, field, expected, predicted) across the whole pass.
    const grades: GradeCache = new Map();
    // Baseline fills first: the transcripts of those scenarios are graded against them.
    await pool(refTodo, CONCURRENCY(), async (s) => {
      try {
        s.refFill = await referenceFill(s);
        await Scenario.updateOne({ _id: s._id }, { refFill: s.refFill });
        await Run.updateOne({ _id: runId }, { $inc: { formFillDone: 1 } });
      } catch (e) {
        await fail(e);
      }
    });
    await pool(todo, CONCURRENCY(), async (r) => {
      const sc = scById.get(scenarioBySample.get(String(r.sampleId)) ?? "");
      try {
        if (!sc?.form?.fields?.length) throw new Error("Scenario or its form is missing");
        const truth = sc ? truthFor(sc) : null;
        if (!truth) throw new Error("No ground truth and no reference-transcript form fill for this scenario");
        const ff: FormFillResult = { ...(await evaluateTranscript(truth, r.hypothesis ?? "", { map: grades, scope: String(sc._id) })), groundTruth: sc!.expected?.length ? "scenario" : "reference_fill" };
        await Result.updateOne({ _id: r._id }, { $set: { formFill: ff, formFillError: "" } });
        await Run.updateOne({ _id: runId }, { $inc: { formFillDone: 1 } });
      } catch (e) {
        const msg = await fail(e);
        await Result.updateOne({ _id: r._id }, { $set: { formFillError: msg } });
      }
    });
    const total = todo.length + refTodo.length;
    const failed = (await Run.findById(runId, { formFillFailed: 1 }).lean())?.formFillFailed ?? 0;
    await Run.updateOne(
      { _id: runId },
      {
        formFillStatus: failed && failed === total ? "failed" : "done",
        formFillError: failed ? `Form fill failed on ${failed} of ${total} transcript(s). First error: ${firstErr}` : "",
      }
    );
  } finally {
    activeFills.delete(runId);
  }
}

// ── summary ─────────────────────────────────────────────────────────────────

export type FormFillSummary = {
  name: string;
  modelId: string;
  transcripts: number;
  fields: number;
  accuracy: number | null;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  correct: number;
  partial: number;
  incorrect: number;
  missed: number;
  hallucinated: number;
  correctEmpty: number;
  filled: number; // fields the fill gave a value
  right: number; // fields scored fully right: correct + correctly left empty
  extrasRecall: number | null;
};

/** Micro-averaged form-fill metrics over a list of results. */
export function aggregate(name: string, modelId: string, list: FormFillResult[]): FormFillSummary {
  const all = list.flatMap((r) => r.fields);
  const sum = (a: FieldOutcome[]) => a.reduce((s, f) => s + f.score, 0);
  const exp = all.filter((f) => !isEmpty(f.expected));
  const pred = all.filter((f) => !isEmpty(f.predicted));
  const precision = pred.length ? sum(pred.filter((f) => !isEmpty(f.expected))) / pred.length : null;
  const recall = exp.length ? sum(exp) / exp.length : null;
  const extras = list.flatMap((r) => r.extras ?? []);
  const n = (s: FieldStatus) => all.filter((f) => f.status === s).length;
  return {
    name,
    modelId,
    transcripts: list.length,
    fields: all.length,
    accuracy: all.length ? sum(all) / all.length : null,
    precision,
    recall,
    f1: precision != null && recall != null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null,
    correct: n("correct"),
    correctEmpty: n("correct_empty"),
    filled: pred.length,
    right: n("correct") + n("correct_empty"),
    partial: n("partial"),
    incorrect: n("incorrect"),
    missed: n("missed"),
    hallucinated: n("hallucinated"),
    extrasRecall: extras.length ? extras.filter((x) => x.captured).length / extras.length : null,
  };
}

/** What summaryFromCounts reads from a stored FormFillResult: project only these for a fast query. */
export const COUNTS_PROJECTION = { "formFill.counts": 1, "formFill.extras.captured": 1 } as const;
type CountsOnly = { counts: FormFillResult["counts"]; extras?: { captured: boolean }[] };

/**
 * Same numbers as aggregate(), from each result's stored status counts instead of its field list (a tenth of
 * the data to read). Scores: correct and correct_empty 1, partial 0.5, the rest 0.
 */
export function summaryFromCounts(name: string, modelId: string, list: CountsOnly[]): FormFillSummary {
  const n = (k: keyof FormFillResult["counts"]) => list.reduce((s, r) => s + (r.counts?.[k] ?? 0), 0);
  const [correct, partial, incorrect, missed, hallucinated, correctEmpty] = [n("correct"), n("partial"), n("incorrect"), n("missed"), n("hallucinated"), n("correct_empty")];
  const total = n("total"), expected = n("expectedFilled"), filled = n("predictedFilled");
  const valueScore = correct + 0.5 * partial; // score of the fields that had an expected value
  const precision = filled ? valueScore / filled : null;
  const recall = expected ? valueScore / expected : null;
  const extras = list.reduce((s, r) => s + (r.extras?.length ?? 0), 0);
  return {
    name,
    modelId,
    transcripts: list.length,
    fields: total,
    accuracy: total ? (valueScore + correctEmpty) / total : null,
    precision,
    recall,
    f1: precision != null && recall != null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null,
    correct,
    partial,
    incorrect,
    missed,
    hallucinated,
    correctEmpty,
    filled,
    right: correct + correctEmpty,
    extrasRecall: extras ? list.reduce((s, r) => s + (r.extras?.filter((x) => x.captured).length ?? 0), 0) / extras : null,
  };
}
