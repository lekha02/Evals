import { assertId, handler, notFound } from "@/lib/api";
import { Dataset, Result, Run, Sample } from "@/lib/schemas";
import { deleteObject } from "@/lib/storage";

type Ctx = RouteContext<"/api/datasets/[id]">;

export const GET = handler(async (_req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const dataset = await Dataset.findById(id).lean();
  if (!dataset) notFound();
  const samples = await Sample.find({ datasetId: id }).sort({ name: 1 }).lean();
  return Response.json({ dataset, samples });
});

export const PATCH = handler(async (req: Request, ctx: Ctx) => {
  const body = await req.json();
  const update: Record<string, string> = {};
  for (const k of ["name", "description", "language"]) if (typeof body[k] === "string") update[k] = body[k];
  const d = await Dataset.findByIdAndUpdate(assertId((await ctx.params).id), update, { new: true }).lean();
  return d ? Response.json(d) : notFound();
});

export const DELETE = handler(async (_req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const samples = await Sample.find({ datasetId: id }, { audioKey: 1 }).lean();
  await Promise.allSettled(samples.map((s) => deleteObject(s.audioKey)));
  const runs = await Run.find({ datasetId: id }, { _id: 1 }).lean();
  await Result.deleteMany({ runId: { $in: runs.map((r) => r._id) } });
  await Run.deleteMany({ datasetId: id });
  await Sample.deleteMany({ datasetId: id });
  await Dataset.deleteOne({ _id: id });
  return Response.json({ ok: true });
});
