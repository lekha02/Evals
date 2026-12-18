import { Types } from "mongoose";
import { assertId, escapeRegex, handler, notFound, pageParams } from "@/lib/api";
import { Result, Run, Sample } from "@/lib/schemas";

/** Per model, what a collapsed sample row shows. */
type ResultBrief = {
  modelId: string;
  wer: number | null;
  error: string;
  termCount: number;
  termErrors: number;
  judgeScore: number | null;
  judgeCritical: number;
  judgeMajor: number;
  latencyMs: number | null;
  formFillAccuracy: number | null;
};

/**
 * One page of a run's samples with a compact per-model result (no transcripts).
 *   ?page=&limit=  (default 10)
 *   ?q=            search sample name and reference text
 *   ?filter=       all | worst (highest mean WER first) | errors (a model failed) | critical (judge critical/major first)
 */
export const GET = handler(async (req: Request, ctx: RouteContext<"/api/runs/[id]/samples">) => {
  const id = assertId((await ctx.params).id);
  const run = await Run.findById(id, { datasetId: 1 }).lean();
  if (!run) notFound();
  const url = new URL(req.url);
  const q = url.searchParams.get("q")?.trim() ?? "";
  const filter = url.searchParams.get("filter") ?? "all";
  const { skip, limit, page } = pageParams(req.url);

  const match: Record<string, unknown> = { datasetId: run.datasetId };
  if (q) {
    const re = new RegExp(escapeRegex(q), "i");
    match.$or = [{ name: re }, { reference: re }];
  }
  // Small fields only: hasRef instead of the reference text.
  const samples = await Sample.aggregate<{ _id: Types.ObjectId; name: string; durationSec: number; hasRef: boolean }>([
    { $match: match },
    { $sort: { name: 1 } },
    { $project: { name: 1, durationSec: 1, hasRef: { $ne: [{ $trim: { input: { $ifNull: ["$reference", ""] } } }, ""] } } },
  ]);
  const results = await Result.find(
    { runId: new Types.ObjectId(id), ...(q ? { sampleId: { $in: samples.map((s) => s._id) } } : {}) },
    { sampleId: 1, modelId: 1, wer: 1, error: 1, termCount: 1, termErrors: 1, latencyMs: 1, "judge.score": 1, "judge.critical": 1, "judge.major": 1, "formFill.accuracy": 1, "formFill.counts": 1 }
  ).lean();
  const bySample = new Map<string, ResultBrief[]>();
  for (const r of results) {
    const j = r.judge as { score?: number; critical?: number; major?: number } | undefined;
    const list = bySample.get(String(r.sampleId)) ?? [];
    list.push({
      modelId: String(r.modelId),
      wer: r.wer ?? null,
      error: r.error ?? "",
      termCount: r.termCount ?? 0,
      termErrors: r.termErrors ?? 0,
      judgeScore: j?.score ?? null,
      judgeCritical: j?.critical ?? 0,
      judgeMajor: j?.major ?? 0,
      latencyMs: r.latencyMs ?? null,
      formFillAccuracy: scoredAccuracy(r.formFill as FillCounts | undefined),
    });
    bySample.set(String(r.sampleId), list);
  }

  let rows = samples.map((s) => ({ _id: String(s._id), name: s.name, durationSec: s.durationSec, hasRef: s.hasRef, results: bySample.get(String(s._id)) ?? [] }));
  if (filter === "errors") rows = rows.filter((s) => s.results.some((r) => r.error));
  if (filter === "critical") {
    const sev = (s: (typeof rows)[number]) => s.results.reduce((a, r) => a + r.judgeCritical * 1000 + r.judgeMajor, 0);
    rows = rows.filter((s) => sev(s) > 0).sort((a, b) => sev(b) - sev(a));
  }
  if (filter === "worst") {
    const avg = (s: (typeof rows)[number]) => {
      const w = s.results.map((r) => r.wer).filter((v): v is number => v != null);
      return w.length ? w.reduce((a, b) => a + b, 0) / w.length : -1;
    };
    rows = [...rows].sort((a, b) => avg(b) - avg(a));
  }
  return Response.json({ total: rows.length, page, limit, rows: rows.slice(skip, skip + limit) });
});

type FillCounts = { accuracy?: number; counts?: Partial<Record<"total" | "hallucinated" | "correct" | "partial" | "correct_empty", number>> };
/** Accuracy over scored fields only: hallucinated ones (empty ground truth, filled anyway) are left out, whenever the fill was stored. */
function scoredAccuracy(ff: FillCounts | undefined): number | null {
  const c = ff?.counts;
  if (!c?.total) return ff?.accuracy ?? null;
  const scored = c.total - (c.hallucinated ?? 0);
  return scored > 0 ? ((c.correct ?? 0) + 0.5 * (c.partial ?? 0) + (c.correct_empty ?? 0)) / scored : null;
}
