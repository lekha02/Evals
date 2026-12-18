import { Types } from "mongoose";
import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { defaultFormFillModel, formFillConfigError, formFillModels, graderLlm, skillTag } from "@/lib/formfill";
import { goldenFillDataset, goldenJob, goldenSummary, isGoldenFilling } from "@/lib/goldenFill";
import { Dataset, Scenario } from "@/lib/schemas";

/**
 * Golden-transcript form fill (src/lib/goldenFill.ts).
 *   GET                  datasets that have scenarios to fill, plus the fill-model choices
 *   GET ?datasetId=…     that dataset's job progress, summary per fill model and per-scenario scores
 */
export const GET = handler(async (req: Request) => {
  const datasetId = new URL(req.url).searchParams.get("datasetId");
  const config = { models: formFillModels(), defaultModel: defaultFormFillModel(), graderModel: graderLlm().model, skill: skillTag() };
  if (!datasetId) {
    const counts = await Scenario.aggregate<{ _id: Types.ObjectId; scenarios: number; withGroundTruth: number }>([
      { $match: { status: "completed", "form.fields.0": { $exists: true }, reference: { $nin: ["", null] } } },
      { $group: { _id: "$datasetId", scenarios: { $sum: 1 }, withGroundTruth: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ["$expected", []] } }, 0] }, 1, 0] } } } },
    ]);
    const datasets = await Dataset.find({ _id: { $in: counts.map((c) => c._id) } }, { name: 1, language: 1 }).sort({ createdAt: -1 }).lean();
    const byId = new Map(counts.map((c) => [String(c._id), c]));
    return Response.json({
      ...config,
      datasets: datasets.map((d) => {
        const c = byId.get(String(d._id));
        return { _id: String(d._id), name: d.name, language: d.language, scenarios: c?.scenarios ?? 0, withGroundTruth: c?.withGroundTruth ?? 0 };
      }),
    });
  }
  const id = assertId(datasetId);
  const dataset = await Dataset.findById(id, { name: 1 }).lean();
  if (!dataset) notFound("Dataset not found");
  return Response.json({ ...config, dataset: { _id: id, name: dataset.name }, job: goldenJob(id), ...(await goldenSummary(id)) });
});

/** body: { datasetId, model?, force? } — fill every scenario of the dataset from its golden transcript, in the background. */
export const POST = handler(async (req: Request) => {
  const { datasetId, force, model: asked } = await req.json().catch(() => ({}));
  const id = assertId(String(datasetId ?? ""));
  const model = typeof asked === "string" && asked.trim() ? asked.trim() : defaultFormFillModel();
  if (!formFillModels().includes(model)) throw new HttpError(400, `Unknown form-fill model ${model}. Allowed (FORMFILL_MODELS): ${formFillModels().join(", ")}`);
  if (!(await Dataset.exists({ _id: id }))) notFound("Dataset not found");
  if (isGoldenFilling(id)) throw new HttpError(409, "A golden fill is already running for this dataset");
  const cfgErr = formFillConfigError();
  if (cfgErr) throw new HttpError(400, cfgErr);
  void goldenFillDataset(id, { force: !!force, model });
  return Response.json({ ok: true });
});
