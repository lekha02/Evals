import { randomUUID } from "crypto";
import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { AUDIO_EXTS, audioDurationSec, mimeFor } from "@/lib/audio";
import { refreshDatasetStats } from "@/lib/datasets";
import { cleanFindings, type Finding } from "@/lib/findings";
import { Dataset, Sample } from "@/lib/schemas";
import { putObject } from "@/lib/storage";

/**
 * Add samples. multipart/form-data with repeated pairs:
 *   audio   : File          (one or more)
 *   reference: string       (same order as audio; may be empty)
 *   source  : "file" | "text" | "json" | "form"
 *   findings: JSON string (same order as audio; optional) — [[text, label, [[start, end]]], ...]
 */
export const POST = handler(async (req: Request, ctx: RouteContext<"/api/datasets/[id]/samples">) => {
  const id = assertId((await ctx.params).id);
  if (!(await Dataset.exists({ _id: id }))) notFound("Dataset not found");
  const form = await req.formData();
  const files = form.getAll("audio").filter((f): f is File => f instanceof File);
  const refs = form.getAll("reference").map(String);
  const source = String(form.get("source") || "file");
  if (!files.length) throw new HttpError(400, "at least one audio file is required");
  let findings: Finding[][];
  try {
    findings = form.getAll("findings").map((f) => cleanFindings(String(f)));
  } catch (e) {
    throw new HttpError(400, `Invalid clinical findings: ${(e as Error).message}`);
  }

  const created: unknown[] = [];
  for (const [i, file] of files.entries()) {
    const ext = file.name.split(".").pop()?.toLowerCase() || "";
    if (!AUDIO_EXTS.includes(ext)) throw new HttpError(400, `${file.name}: unsupported audio type`);
    const data = Buffer.from(await file.arrayBuffer());
    const mimeType = mimeFor(file.name, file.type);
    const safeName = file.name.replace(/[^\w.\-]+/g, "_");
    const audioKey = await putObject(`datasets/${id}/${randomUUID()}-${safeName}`, data, mimeType);
    created.push(
      await Sample.create({
        datasetId: id,
        name: file.name,
        audioKey,
        mimeType,
        sizeBytes: data.length,
        durationSec: await audioDurationSec(data, mimeType),
        reference: refs[i] ?? "",
        ...(findings[i]?.length ? { findings: findings[i] } : {}),
        source: (["file", "text", "json", "form"].includes(source) ? source : "file") as "file" | "text" | "json" | "form",
      })
    );
  }
  await refreshDatasetStats(id);
  return Response.json(created, { status: 201 });
});
