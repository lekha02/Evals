import type { Types } from "mongoose";
import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { COUNTS_PROJECTION, formFillConfigError, formFillRun, isFormFilling, showValue, summaryFromCounts, type FormFillResult } from "@/lib/formfill";
import { isRunActive } from "@/lib/runner";
import { AsrModel, Result, Run, Sample, Scenario } from "@/lib/schemas";

type Ctx = RouteContext<"/api/runs/[id]/formfill">;

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * Form-fill results of a run.
 *   JSON: { status, progress, summary: [one row per ASR model] }, from each result's stored counts (fast).
 *         One sample's fills, field by field, come from /api/runs/[id]/samples/[sampleId].
 *   ?format=csv : one row per (sample, transcript source, field)
 */
export const GET = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const run = await Run.findById(id).lean();
  if (!run) notFound();
  const samples = await Sample.find({ datasetId: run.datasetId, scenarioId: { $ne: null } }, { name: 1, scenarioId: 1 }).sort({ name: 1 }).lean();
  const models = await AsrModel.find({ _id: { $in: run.modelIds } }, { name: 1 }).lean();
  if (new URL(req.url).searchParams.get("format") === "csv") return csv(id, samples, models);

  const [baselineSamples, results] = await Promise.all([
    // Scenarios without ground truth are graded against the reference transcript's fill (their expected values).
    Scenario.countDocuments({ _id: { $in: samples.map((s) => s.scenarioId) }, "refFill.groundTruth": "reference_fill" }),
    Result.find({ runId: id, sampleId: { $in: samples.map((s) => s._id) }, "formFill.counts": { $exists: true } }, { modelId: 1, ...COUNTS_PROJECTION }).lean(),
  ]);
  const summary = models.map((m) =>
    summaryFromCounts(
      m.name,
      String(m._id),
      results.filter((r) => String(r.modelId) === String(m._id)).map((r) => r.formFill as Parameters<typeof summaryFromCounts>[2][number])
    )
  );
  return Response.json({
    status: run.formFillStatus,
    done: run.formFillDone,
    total: run.formFillTotal,
    failed: run.formFillFailed,
    error: run.formFillError,
    running: isFormFilling(id),
    scenarioSamples: samples.length,
    baselineSamples,
    summary,
  });
});

type SampleLean = { _id: Types.ObjectId; name: string; scenarioId?: Types.ObjectId | null };
/** CSV export: every field of every fill (loads the full form fills, so only on request). */
async function csv(id: string, samples: SampleLean[], models: { _id: Types.ObjectId; name: string }[]) {
  const scenarios = await Scenario.find({ _id: { $in: samples.map((s) => s.scenarioId) } }, { name: 1 }).lean();
  const scById = new Map(scenarios.map((s) => [String(s._id), s]));
  const results = await Result.find({ runId: id, sampleId: { $in: samples.map((s) => s._id) } }, { modelId: 1, sampleId: 1, formFill: 1 }).lean();
  const rows = samples.map((s) => ({
    sampleName: s.name,
    scenarioName: scById.get(String(s.scenarioId))?.name ?? "",
    results: models.map((m) => ({
      modelName: m.name,
      formFill: results.find((x) => String(x.modelId) === String(m._id) && String(x.sampleId) === String(s._id))?.formFill ?? null,
    })),
  }));
  const head = ["sample", "scenario", "transcript_source", "field", "label", "status", "score", "expected", "predicted", "evidence", "note"];
  const lines = [head.join(",")];
  for (const row of rows) {
    const sources = row.results.map((r): [string, FormFillResult | null] => [r.modelName, r.formFill as FormFillResult | null]);
    for (const [src, ff] of sources) {
      if (!ff?.fields) continue;
      for (const f of ff.fields)
        lines.push([row.sampleName, row.scenarioName, src, f.key, f.label, f.status, f.score, showValue(f.expected), showValue(f.predicted), f.evidence, f.note].map(csvCell).join(","));
      for (const o of ff.otherInfo ?? []) lines.push([row.sampleName, row.scenarioName, src, "(other information)", o.category, "outside_form", "", "", o.text, "", ""].map(csvCell).join(","));
    }
  }
  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="formfill-${id}.csv"` },
  });
}

/** body: { force?: boolean } — start the form fill in the background. */
export const POST = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const { force } = await req.json().catch(() => ({}));
  if (!(await Run.exists({ _id: id }))) notFound();
  if (isRunActive(id)) throw new HttpError(409, "Run is still in progress");
  if (isFormFilling(id)) throw new HttpError(409, "Form fill is already running for this run");
  const cfgErr = formFillConfigError();
  if (cfgErr) throw new HttpError(400, cfgErr);
  formFillRun(id, { force: !!force }).catch((e) => Run.updateOne({ _id: id }, { formFillStatus: "failed", formFillError: String(e?.message || e) }));
  return Response.json({ ok: true });
});
