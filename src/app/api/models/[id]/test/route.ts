import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { mimeFor } from "@/lib/audio";
import { transcribe } from "@/lib/providers";
import { AsrModel } from "@/lib/schemas";

/** Quick smoke test: transcribe one uploaded clip with this model (nothing is stored). */
export const POST = handler(async (req: Request, ctx: RouteContext<"/api/models/[id]/test">) => {
  const m = await AsrModel.findById(assertId((await ctx.params).id)).lean();
  if (!m) notFound();
  const form = await req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "file is required");
  const data = Buffer.from(await file.arrayBuffer());
  const t0 = performance.now();
  try {
    const out = await transcribe(m, { data, filename: file.name, mimeType: mimeFor(file.name, file.type) });
    return Response.json({ text: out.text, latencyMs: performance.now() - t0 });
  } catch (e) {
    throw new HttpError(502, (e as Error).message);
  }
});
