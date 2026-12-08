import { Types } from "mongoose";
import { assertId, handler, notFound, pageParams } from "@/lib/api";
import { Dataset, Result, Run, Sample } from "@/lib/schemas";
import { deleteObject } from "@/lib/storage";

type Ctx = RouteContext<"/api/datasets/[id]">;

/**
 * ?page=&limit=  one page of samples (sorted by name) + total, and counts over all samples
 * ?names=1       only { _id, name } of every sample (to match uploaded files to samples)
 * neither        every sample (older callers)
 */
export const GET = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const dataset = await Dataset.findById(id).lean();
  if (!dataset) notFound();
  const datasetId = new Types.ObjectId(id);
  if (new URL(req.url).searchParams.get("names")) {
    return Response.json({ dataset, samples: await Sample.find({ datasetId }, { name: 1 }).sort({ name: 1 }).lean() });
  }
  const { paged, skip, limit, page } = pageParams(req.url);
  if (!paged) return Response.json({ dataset, samples: await Sample.find({ datasetId }).sort({ name: 1 }).lean() });
  const [samples, counts] = await Promise.all([
    Sample.find({ datasetId }).sort({ name: 1 }).skip(skip).limit(limit).lean(),
    Sample.aggregate<{ total: number; missing: number; withFindings: number }>([
      { $match: { datasetId } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          missing: { $sum: { $cond: [{ $eq: [{ $trim: { input: { $ifNull: ["$reference", ""] } } }, ""] }, 1, 0] } },
          withFindings: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ["$findings", []] } }, 0] }, 1, 0] } },
        },
      },
    ]),
  ]);
  const c = counts[0] ?? { total: 0, missing: 0, withFindings: 0 };
  return Response.json({ dataset, samples, page, limit, total: c.total, missing: c.missing, withFindings: c.withFindings });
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
