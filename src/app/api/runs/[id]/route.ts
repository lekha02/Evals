import type { Types } from "mongoose";
import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { computeSummary, isRunActive, rescoreRun, startRun } from "@/lib/runner";
import { AsrModel, Result, Run, Sample } from "@/lib/schemas";

type Ctx = RouteContext<"/api/runs/[id]">;

export const GET = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const run = await Run.findById(id).populate("datasetId", "name").lean();
  if (!run) notFound();
  const active = isRunActive(id) && !["completed", "failed", "cancelled"].includes(run.status);
  const withResults = new URL(req.url).searchParams.get("results") !== "0";
  const [models, samples, results] = await Promise.all([
    AsrModel.find({ _id: { $in: run.modelIds } }, { name: 1, provider: 1, modelId: 1 }).lean(),
    withResults
      ? Sample.find({ datasetId: (run.datasetId as unknown as { _id: Types.ObjectId })._id }, { name: 1, reference: 1, durationSec: 1 })
          .sort({ name: 1 })
          .lean()
      : [],
    withResults
      ? Result.find(
          { runId: id },
          { raw: 0, createdAt: 0, updatedAt: 0, reference: 0 }
        ).lean()
      : [],
  ]);
  // While running, show live metrics computed from results so far.
  const summary = active || !run.summary?.length ? await computeSummary(id) : run.summary;
  return Response.json({ run: { ...run, summary }, active, models, samples, results });
});

/** body: { action: "cancel" | "resume" | "rescore" } */
export const POST = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const { action } = await req.json();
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
