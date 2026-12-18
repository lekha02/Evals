import { assertId, handler, notFound } from "@/lib/api";
import { goldenScenario } from "@/lib/goldenFill";

/** One scenario's golden-transcript fills, field by field, for every fill model. */
export const GET = handler(async (_req: Request, ctx: RouteContext<"/api/golden-fill/scenarios/[id]">) => {
  const s = await goldenScenario(assertId((await ctx.params).id));
  if (!s) notFound("Scenario not found");
  return Response.json(s);
});
