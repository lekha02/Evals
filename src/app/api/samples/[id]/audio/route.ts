import { assertId, handler, notFound } from "@/lib/api";
import { Sample } from "@/lib/schemas";
import { getObject } from "@/lib/storage";

/** Stream a sample's audio (proxied so storage credentials never reach the browser). */
export const GET = handler(async (_req: Request, ctx: RouteContext<"/api/samples/[id]/audio">) => {
  const s = await Sample.findById(assertId((await ctx.params).id)).lean();
  if (!s) notFound();
  const data = await getObject(s.audioKey);
  return new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": s.mimeType,
      "Content-Length": String(data.length),
      "Cache-Control": "private, max-age=3600",
    },
  });
});
