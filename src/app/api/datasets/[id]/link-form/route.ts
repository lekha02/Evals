import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { linkSamplesToForm } from "@/lib/scenarios";
import { Dataset } from "@/lib/schemas";

/** body: { formTemplateId, scope?: "all" | "scribe" } — link the dataset's unlinked samples to a form (for form fill). */
export const POST = handler(async (req: Request, ctx: RouteContext<"/api/datasets/[id]/link-form">) => {
  const id = assertId((await ctx.params).id);
  if (!(await Dataset.exists({ _id: id }))) notFound("Dataset not found");
  const { formTemplateId, scope } = await req.json();
  if (!formTemplateId) throw new HttpError(400, "formTemplateId is required");
  try {
    const out = await linkSamplesToForm(id, String(formTemplateId), scope === "scribe" ? "scribe" : "all");
    if (!out.linked) throw new Error(out.skipped ? "No sample has a reference transcript to fill from" : "All samples are already linked to a form");
    return Response.json(out);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
