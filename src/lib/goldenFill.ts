/**
 * Golden-transcript form fill: fills each scenario's form from its GROUND-TRUTH transcript (scenario.reference),
 * not from an ASR model's transcript. It measures the fill model alone, with no ASR errors in the input, so
 * it gives the ceiling the ASR-transcript fills (src/lib/formfill.ts) can be compared against.
 *
 * It does not depend on a run: it works per dataset, over that dataset's completed scenarios. Each fill
 * model's result is stored on the Scenario (goldenFillBy.<modelKey>), so one dataset can compare models.
 * Extraction and grading are the same as for run fills (extractForm / gradeForm, same skill, same grader
 * model), so golden and ASR-transcript scores compare directly.
 *
 * Scenarios without ground truth (audio-only) are graded against the reference fill, as in runs. That fill is
 * made from the same golden transcript by the grader model, so for them the score only shows agreement with
 * the grader model (and the grader model's own golden fill scores ~100%). They are flagged as reference_fill.
 */
import { Types } from "mongoose";
import type { FormField } from "./forms";
import {
  defaultFormFillModel,
  evaluateTranscript,
  formFillConfigError,
  graderLlm,
  modelKey,
  referenceFill,
  sortFillModels,
  truthFor,
  aggregate,
  type FormFillResult,
  type FormFillSummary,
  type GradeCache,
} from "./formfill";
import { pool } from "./pool";
import type { ExpectedField, ExtraInfo } from "./scenarios";
import { Scenario } from "./schemas";

const CONCURRENCY = () => Math.max(1, Number(process.env.FORMFILL_CONCURRENCY) || 4);

export type GoldenJob = { model: string; done: number; total: number; failed: number; error: string; running: boolean; startedAt: Date; finishedAt?: Date };

// Progress per dataset, kept on globalThis so it survives dev hot reloads. Results themselves are on the Scenarios.
const g = globalThis as unknown as { __goldenFills?: Map<string, GoldenJob> };
const jobs: Map<string, GoldenJob> = (g.__goldenFills ??= new Map());
export const goldenJob = (datasetId: string) => jobs.get(datasetId) ?? null;
export const isGoldenFilling = (datasetId: string) => !!jobs.get(datasetId)?.running;

type ScenarioLean = {
  _id: Types.ObjectId;
  name: string;
  form: { fields: FormField[] };
  expected: ExpectedField[];
  extras: ExtraInfo[];
  reference: string;
  refFill?: FormFillResult;
  goldenFillBy?: Record<string, FormFillResult>;
  goldenFillErrorBy?: Record<string, string>;
};

/** The scenarios of a dataset that can be golden-filled: completed, with a form and a reference transcript. */
export const GOLDEN_FILTER = (datasetId: string) => ({
  datasetId: new Types.ObjectId(datasetId),
  status: "completed" as const,
  "form.fields.0": { $exists: true },
  reference: { $nin: ["", null] },
});

/**
 * Fill every scenario's form from its golden transcript with one fill model, then grade it.
 * `force` redoes the scenarios that already have a golden fill by this model.
 */
export async function goldenFillDataset(datasetId: string, { force = false, model = defaultFormFillModel() }: { force?: boolean; model?: string } = {}) {
  const cfgErr = formFillConfigError();
  if (cfgErr) throw new Error(cfgErr);
  if (isGoldenFilling(datasetId)) return;
  const job: GoldenJob = { model, done: 0, total: 0, failed: 0, error: "", running: true, startedAt: new Date() };
  jobs.set(datasetId, job);
  try {
    const k = modelKey(model);
    const graderModel = graderLlm().model;
    const scenarios = (await Scenario.find(GOLDEN_FILTER(datasetId)).lean()) as unknown as ScenarioLean[];
    if (!scenarios.length) throw new Error("This dataset has no completed scenarios with a form and a reference transcript.");
    const todo = force ? scenarios : scenarios.filter((s) => !s.goldenFillBy?.[k]);
    // Scenarios without ground truth are graded against the reference fill: make it first where it's missing or stale.
    const refTodo = todo.filter((s) => !s.expected?.length && (!s.refFill || s.refFill.model !== graderModel));
    job.total = todo.length + refTodo.length;

    let firstErr = "";
    const fail = (e: unknown) => {
      const msg = String((e as Error)?.message || e).slice(0, 1000);
      firstErr ||= msg;
      job.done++;
      job.failed++;
      return msg;
    };
    await pool(refTodo, CONCURRENCY(), async (s) => {
      try {
        s.refFill = await referenceFill(s);
        await Scenario.updateOne({ _id: s._id }, { refFill: s.refFill });
        job.done++;
      } catch (e) {
        fail(e);
      }
    });
    const grades: GradeCache = new Map();
    await pool(todo, CONCURRENCY(), async (s) => {
      try {
        const truth = truthFor(s);
        if (!truth) throw new Error("No ground truth and no reference-transcript form fill for this scenario");
        const ff: FormFillResult = {
          ...(await evaluateTranscript(truth, s.reference, { map: grades, scope: String(s._id) }, model)),
          groundTruth: s.expected?.length ? "scenario" : "reference_fill",
        };
        await Scenario.updateOne({ _id: s._id }, { $set: { [`goldenFillBy.${k}`]: ff, [`goldenFillLite.${k}`]: goldenLite(ff), [`goldenFillErrorBy.${k}`]: "" } });
        job.done++;
      } catch (e) {
        const msg = fail(e);
        await Scenario.updateOne({ _id: s._id }, { $set: { [`goldenFillErrorBy.${k}`]: msg } });
      }
    });
    if (job.failed) job.error = `Golden fill failed on ${job.failed} of ${job.total}. First error: ${firstErr}`;
  } catch (e) {
    job.error = String((e as Error)?.message || e);
  } finally {
    job.running = false;
    job.finishedAt = new Date();
  }
}

/** The light part of a golden fill the dashboard reads (src/app/api/stats), stored per model in goldenFillLite. */
export const goldenLite = (ff: FormFillResult) => ({
  model: ff.model,
  counts: ff.counts,
  extras: (ff.extras ?? []).map((x) => ({ captured: x.captured })),
  groundTruth: ff.groundTruth ?? "scenario",
});
export type GoldenLite = ReturnType<typeof goldenLite>;

// ── read side ───────────────────────────────────────────────────────────────

export type GoldenRow = {
  _id: string;
  name: string;
  groundTruth: "scenario" | "reference_fill";
  fills: Record<string, { accuracy: number | null; recall: number | null; counts: FormFillResult["counts"] } | { error: string }>;
};

/** Accuracy over scored fields (hallucinated = empty ground truth, filled anyway: not scored). */
const scoredAccuracy = (c: FormFillResult["counts"]) => {
  const scored = c.total - c.hallucinated;
  return scored > 0 ? (c.correct + 0.5 * c.partial + c.correct_empty) / scored : null;
};

/** Summary per fill model (one row with ground truth, one for audio-only scenarios) and per-scenario scores. */
export async function goldenSummary(datasetId: string) {
  const scenarios = (await Scenario.find(GOLDEN_FILTER(datasetId), { name: 1, expected: 1, goldenFillBy: 1, goldenFillErrorBy: 1 })
    .sort({ name: 1 })
    .lean()) as unknown as ScenarioLean[];
  const fillsOf = (s: ScenarioLean) => Object.values(s.goldenFillBy ?? {}).filter((f) => f?.fields);
  const models = sortFillModels([...new Set(scenarios.flatMap((s) => fillsOf(s).map((f) => f.model)))]);
  const withTruth = (s: ScenarioLean) => !!s.expected?.length;
  const byModel = models.map((m) => {
    const pick = (keep: (s: ScenarioLean) => boolean) => scenarios.filter(keep).flatMap((s) => fillsOf(s).filter((f) => f.model === m));
    const rows: FormFillSummary[] = [aggregate("Ground truth", m, pick(withTruth))];
    const baseline = pick((s) => !withTruth(s));
    if (baseline.length) rows.push(aggregate("No ground truth (vs reference fill)", m, baseline));
    return { model: m, summary: rows.filter((r) => r.transcripts > 0) };
  });
  const rows: GoldenRow[] = scenarios.map((s) => {
    const fills: GoldenRow["fills"] = {};
    for (const m of models) {
      const ff = s.goldenFillBy?.[modelKey(m)];
      const err = s.goldenFillErrorBy?.[modelKey(m)];
      if (ff?.counts) fills[m] = { accuracy: scoredAccuracy(ff.counts), recall: ff.recall, counts: ff.counts };
      else if (err) fills[m] = { error: err };
    }
    return { _id: String(s._id), name: s.name, groundTruth: withTruth(s) ? "scenario" : "reference_fill", fills };
  });
  return { scenarios: scenarios.length, withGroundTruth: scenarios.filter(withTruth).length, fillModels: models, byModel, rows };
}

/** One scenario's golden fills in full (every fill model), for the field-by-field grid. */
export async function goldenScenario(scenarioId: string) {
  const s = (await Scenario.findById(scenarioId, { name: 1, expected: 1, reference: 1, goldenFillBy: 1, goldenFillErrorBy: 1 }).lean()) as unknown as ScenarioLean | null;
  if (!s) return null;
  const fills = sortFillModels(Object.values(s.goldenFillBy ?? {}).filter((f) => f?.fields).map((f) => f.model)).map((m) => s.goldenFillBy![modelKey(m)]);
  const errors = Object.entries(s.goldenFillErrorBy ?? {}).filter(([k, e]) => e && !s.goldenFillBy?.[k]).map(([k, e]) => ({ key: k, error: e }));
  return { _id: String(s._id), name: s.name, reference: s.reference, baseline: !s.expected?.length, fills, errors };
}

