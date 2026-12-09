import { Types } from "mongoose";
import { assertId, handler, notFound } from "@/lib/api";
import { fillsOf, formFillModels, type FormFillResult } from "@/lib/formfill";
import { AsrModel, Result, Run, Sample, Scenario } from "@/lib/schemas";

/**
 * Everything about one sample in a run, loaded when the sample is opened: the reference and its clinical
 * terms, every model's transcript (with WER diff texts, judge and missed terms), and its form fills (one per fill model).
 */
export const GET = handler(async (_req: Request, ctx: RouteContext<"/api/runs/[id]/samples/[sampleId]">) => {
  const { id: rawId, sampleId: rawSample } = await ctx.params;
  const id = assertId(rawId);
  const sampleId = assertId(rawSample);
  const [run, sample] = await Promise.all([
    Run.findById(id, { modelIds: 1, datasetId: 1 }).lean(),
    Sample.findById(sampleId, { name: 1, reference: 1, durationSec: 1, findings: 1, scenarioId: 1, datasetId: 1 }).lean(),
  ]);
  if (!run || !sample || String(sample.datasetId) !== String(run.datasetId)) notFound();
  const [results, models, scenario] = await Promise.all([
    Result.find({ runId: new Types.ObjectId(id), sampleId: new Types.ObjectId(sampleId) }, { raw: 0, reference: 0, createdAt: 0, updatedAt: 0 }).lean(),
    AsrModel.find({ _id: { $in: run.modelIds } }, { name: 1 }).lean(),
    sample.scenarioId ? Scenario.findById(sample.scenarioId, { name: 1, "refFill.groundTruth": 1 }).lean() : null,
  ]);
  const byModel = new Map(results.map((r) => [String(r.modelId), r]));
  return Response.json({
    sample: { _id: sample._id, name: sample.name, reference: sample.reference, durationSec: sample.durationSec, findings: sample.findings ?? [] },
    scenario: scenario ? { _id: scenario._id, name: scenario.name, baseline: (scenario.refFill as FormFillResult | undefined)?.groundTruth === "reference_fill" } : null,
    results: models.map((m) => {
      const r = byModel.get(String(m._id));
      const { formFill, formFillError, formFillBy, formFillLite, formFillErrorBy, ...rest } = r ?? ({} as Record<string, unknown>);
      void formFillLite;
      const order = formFillModels();
      const fills = Object.values(fillsOf({ formFill, formFillBy })).sort((a, b) => (order.indexOf(a.model) + 1 || 99) - (order.indexOf(b.model) + 1 || 99));
      const errors = Object.entries((formFillErrorBy as Record<string, string> | undefined) ?? {}).filter(([, e]) => e).map(([model, error]) => ({ model, error }));
      return { modelId: String(m._id), modelName: m.name, result: r ? rest : null, formFill: formFill ?? null, formFillError: formFillError ?? "", fills, fillErrors: errors };
    }),
  });
});
