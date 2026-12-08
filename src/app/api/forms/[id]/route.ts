import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { cleanFields } from "@/lib/forms";
import { FormTemplate, Scenario } from "@/lib/schemas";

type Ctx = RouteContext<"/api/forms/[id]">;

export const GET = handler(async (_req: Request, ctx: Ctx) => {
  const f = await FormTemplate.findById(assertId((await ctx.params).id)).lean();
  if (!f) notFound();
  return Response.json(f);
});

/** Scenarios keep a snapshot of the fields they were generated with, so editing a form doesn't change their ground truth. */
export const PUT = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const body = await req.json();
  const update: Record<string, unknown> = {};
  if (body.name !== undefined) {
    if (!String(body.name).trim()) throw new HttpError(400, "name is required");
    update.name = String(body.name).trim();
  }
  if (body.description !== undefined) update.description = String(body.description);
  if (body.fields !== undefined) {
    try {
      update.fields = cleanFields(body.fields);
    } catch (e) {
      throw new HttpError(400, `Invalid fields: ${(e as Error).message}`);
    }
  }
  const f = await FormTemplate.findByIdAndUpdate(id, update, { new: true }).lean();
  if (!f) notFound();
  return Response.json(f);
});

export const DELETE = handler(async (_req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  if (await Scenario.exists({ formTemplateId: id, status: { $nin: ["completed", "failed"] } }))
    throw new HttpError(409, "Scenarios for this form are still being generated");
  await FormTemplate.deleteOne({ _id: id });
  return Response.json({ ok: true });
});
