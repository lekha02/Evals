import { assertId, handler, notFound } from "@/lib/api";
import { Sample } from "@/lib/schemas";
import { getObject, objectUrl } from "@/lib/storage";

/**
 * A sample's audio. With blob storage the browser is redirected to the blob URL and loads it from there
 * (seeking works, and large files don't pass through the app). With local storage it is served from ./uploads.
 */
export const GET = handler(async (_req: Request, ctx: RouteContext<"/api/samples/[id]/audio">) => {
  const s = await Sample.findById(assertId((await ctx.params).id)).lean();
  if (!s) notFound();
  const url = await objectUrl(s.audioKey);
  if (url) return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "private, no-store" } });
  const data = await getObject(s.audioKey);
  return new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": s.mimeType,
      "Content-Length": String(data.length),
      "Cache-Control": "private, max-age=3600",
    },
  });
});
