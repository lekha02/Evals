import { assertId, handler, notFound } from "@/lib/api";
import { cleanModelInput } from "@/lib/modelInput";
import { AsrModel } from "@/lib/schemas";

type Ctx = RouteContext<"/api/models/[id]">;

export const GET = handler(async (_req: Request, ctx: Ctx) => {
  const m = await AsrModel.findById(assertId((await ctx.params).id)).lean();
  return m ? Response.json(m) : notFound();
});

export const PUT = handler(async (req: Request, ctx: Ctx) => {
  const m = await AsrModel.findByIdAndUpdate(
    assertId((await ctx.params).id),
    cleanModelInput(await req.json()),
    { new: true }
  ).lean();
  return m ? Response.json(m) : notFound();
});

export const DELETE = handler(async (_req: Request, ctx: Ctx) => {
  await AsrModel.deleteOne({ _id: assertId((await ctx.params).id) });
  return Response.json({ ok: true });
});
