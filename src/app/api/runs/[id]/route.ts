import { Types } from "mongoose";
import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { isJudging, judgeConfigError, judgeRun } from "@/lib/judge";
import { computeSummary, isRunActive, rescoreRun, startRun } from "@/lib/runner";
import { AsrModel, Result, Run, Sample } from "@/lib/schemas";

type Ctx = RouteContext<"/api/runs/[id]">;

/**
 * The run, its models and live summary, plus counts for the page header. No transcripts: a page of samples
 * comes from ./samples and one sample's transcripts, clinical terms and form fill from ./samples/[sampleId].
 */
export const GET = handler(async (_req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const run = await Run.findById(id).populate("datasetId", "name").lean();
  if (!run) notFound();
  const active = isRunActive(id) && !["completed", "failed", "cancelled"].includes(run.status);
  const datasetId = (run.datasetId as unknown as { _id: Types.ObjectId })._id;
  const runId = new Types.ObjectId(id);
  const [models, sampleCounts, resultCounts, firstError] = await Promise.all([
    AsrModel.find({ _id: { $in: run.modelIds } }, { name: 1, provider: 1, modelId: 1 }).lean(),
    Sample.aggregate<{ total: number; missingRefs: number }>([
      { $match: { datasetId } },
      { $group: { _id: null, total: { $sum: 1 }, missingRefs: { $sum: { $cond: [{ $eq: [{ $trim: { input: { $ifNull: ["$reference", ""] } } }, ""] }, 1, 0] } } } },
    ]),
    Result.aggregate<{ judgeable: number; unjudged: number }>([
      { $match: { runId, error: "", normReference: { $nin: ["", null] } } },
      { $group: { _id: null, judgeable: { $sum: 1 }, unjudged: { $sum: { $cond: [{ $eq: [{ $type: "$judge.score" }, "missing"] }, 1, 0] } } } },
    ]),
    Result.findOne({ runId, error: { $nin: ["", null] } }, { error: 1 }).lean(),
  ]);
  // While running, show live metrics computed from results so far.
  const summary = active || !run.summary?.length ? await computeSummary(id) : run.summary;
  const judging = isJudging(id);
  const liveSummary = judging ? await computeSummary(id) : summary;
  return Response.json({
    run: { ...run, summary: liveSummary },
    active,
    judging,
    models,
    sampleCount: sampleCounts[0]?.total ?? 0,
    missingRefs: sampleCounts[0]?.missingRefs ?? 0,
    judgeable: resultCounts[0]?.judgeable ?? 0,
    unjudged: resultCounts[0]?.unjudged ?? 0,
    firstError: firstError?.error ?? "",
  });
});

/** body: { action: "cancel" | "resume" | "rescore" | "judge", force?: boolean } — judge: LLM-as-a-judge in the background (force re-judges everything). */
export const POST = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const { action, force } = await req.json();
  const run = await Run.findById(id);
  if (!run) notFound();
  if (action === "cancel") {
    await Run.updateOne({ _id: id }, { cancelRequested: true });
    if (!isRunActive(id)) await Run.updateOne({ _id: id }, { status: "cancelled" });
  } else if (action === "resume") {
    if (isRunActive(id)) throw new HttpError(409, "Run is already in progress");
    await Run.updateOne({ _id: id }, { status: "running", error: "", finishedAt: null });
    startRun(id);
  } else if (action === "rescore") {
    if (isRunActive(id)) throw new HttpError(409, "Run is still in progress");
    await rescoreRun(id);
  } else if (action === "judge") {
    if (isRunActive(id)) throw new HttpError(409, "Run is still in progress");
    if (isJudging(id)) throw new HttpError(409, "LLM judge is already running for this run");
    const cfgErr = judgeConfigError();
    if (cfgErr) throw new HttpError(400, cfgErr);
    judgeRun(id, { force: !!force })
      .catch((e) => Run.updateOne({ _id: id }, { judgeStatus: "failed", judgeError: String(e?.message || e) }))
      .then(async () => Run.updateOne({ _id: id }, { summary: await computeSummary(id) }))
      .catch((e) => console.error(`[judge ${id}]`, e));
  } else {
    throw new HttpError(400, "unknown action");
  }
  return Response.json({ ok: true });
});

export const DELETE = handler(async (_req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  if (isRunActive(id)) await Run.updateOne({ _id: id }, { cancelRequested: true });
  await Result.deleteMany({ runId: id });
  await Run.deleteOne({ _id: id });
  return Response.json({ ok: true });
});
