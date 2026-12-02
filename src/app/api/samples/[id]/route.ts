import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { cleanFindings } from "@/lib/findings";
import { refreshDatasetStats } from "@/lib/datasets";
import { Result, Sample } from "@/lib/schemas";
import { deleteObject } from "@/lib/storage";

type Ctx = RouteContext<"/api/samples/[id]">;

/** Edit a sample's reference transcript, name, or clinical findings (null / [] clears them). */
export const PATCH = handler(async (req: Request, ctx: Ctx) => {
  const body = await req.json();
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  if ("findings" in body) {
    let f;
    try {
      f = cleanFindings(body.findings);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    if (f.length) $set.findings = f;
    else $unset.findings = 1;
  }
  if (typeof body.reference === "string") $set.reference = body.reference;
  if (typeof body.name === "string" && body.name.trim()) $set.name = body.name.trim();
  const update = { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) };
  const s = await Sample.findByIdAndUpdate(assertId((await ctx.params).id), update, { new: true }).lean();
  return s ? Response.json(s) : notFound();
});

export const DELETE = handler(async (_req: Request, ctx: Ctx) => {
  const s = await Sample.findById(assertId((await ctx.params).id)).lean();
  if (!s) notFound();
  await deleteObject(s.audioKey).catch(() => {});
  await Result.deleteMany({ sampleId: s._id });
  await Sample.deleteOne({ _id: s._id });
  await refreshDatasetStats(s.datasetId);
  return Response.json({ ok: true });
});
