import { handler, HttpError } from "@/lib/api";
import { startRun } from "@/lib/runner";
import { AsrModel, Dataset, Run } from "@/lib/schemas";

export const GET = handler(async () => {
  const runs = await Run.find().sort({ createdAt: -1 }).limit(200).populate("datasetId", "name").lean();
  return Response.json(runs);
});

export const POST = handler(async (req: Request) => {
  const body = await req.json();
  const dataset = await Dataset.findById(body.datasetId).lean();
  if (!dataset) throw new HttpError(400, "datasetId is invalid");
  if (!dataset.sampleCount) throw new HttpError(400, "Dataset has no samples");
  const modelIds: string[] = Array.isArray(body.modelIds) ? body.modelIds : [];
  const models = await AsrModel.find({ _id: { $in: modelIds } }, { _id: 1 }).lean();
  if (!models.length) throw new HttpError(400, "Pick at least one model");
  const run = await Run.create({
    name: body.name?.trim() || `${dataset.name} — ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
    datasetId: dataset._id,
    modelIds: models.map((m) => m._id),
    concurrency: Math.min(16, Math.max(1, Number(body.concurrency) || 2)),
    scorer: "python",
    judge: !!body.judge,
    formFill: !!body.formFill,
    total: models.length * dataset.sampleCount,
  });
  startRun(String(run._id));
  return Response.json(run, { status: 201 });
});
