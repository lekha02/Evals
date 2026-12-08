import { assertId, handler, notFound } from "@/lib/api";
import { Sample } from "@/lib/schemas";
import { getObject, objectUrl } from "@/lib/storage";

/**
 * A sample's audio. With blob storage the browser is redirected to the blob URL and loads it from there
 * (seeking works, and large files don't pass through the app). With local storage it is served from ./uploads.
 */
export const GET = handler(async (req: Request, ctx: RouteContext<"/api/samples/[id]/audio">) => {
  const s = await Sample.findById(assertId((await ctx.params).id)).lean();
  if (!s) notFound();
  const url = await objectUrl(s.audioKey);
  if (url) return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "private, no-store" } });
  const data = await getObject(s.audioKey);
  const headers = {
    "Content-Type": s.mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
  };
  // Byte ranges let the player seek (and Safari needs them to play at all).
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (m && (m[1] || m[2])) {
    const size = data.length;
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(end, size - 1);
    if (start > end) {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    }
    return new Response(new Uint8Array(data.subarray(start, end + 1)), {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) },
    });
  }
  return new Response(new Uint8Array(data), { headers: { ...headers, "Content-Length": String(data.length) } });
});
