import { assertId, handler, notFound } from "@/lib/api";
import { AsrModel, Result, Run, Sample } from "@/lib/schemas";
import type { MissedTerm } from "@/lib/wer";

function csvCell(v: unknown) {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** ?format=csv | jsonl  — one row per (model, sample). */
export const GET = handler(async (req: Request, ctx: RouteContext<"/api/runs/[id]/export">) => {
  const id = assertId((await ctx.params).id);
  const run = await Run.findById(id).lean();
  if (!run) notFound();
  const format = new URL(req.url).searchParams.get("format") === "jsonl" ? "jsonl" : "csv";
  const [models, samples, results] = await Promise.all([
    AsrModel.find({ _id: { $in: run.modelIds } }, { name: 1 }).lean(),
    Sample.find({ datasetId: run.datasetId }, { name: 1, durationSec: 1 }).lean(),
    Result.find({ runId: id }).lean(),
  ]);
  const mName = new Map(models.map((m) => [String(m._id), m.name]));
  const sMap = new Map(samples.map((s) => [String(s._id), s]));
  const labels = [...new Set(results.flatMap((r) => (r.termByLabel ?? []).map((x) => x.label ?? "")))].filter(Boolean).sort();
  const timingKeys = [...new Set(results.flatMap((r) => Object.keys((r.timings as object | undefined) ?? {})))];
  const rows = results.map((r) => ({
    model: mName.get(String(r.modelId)) ?? String(r.modelId),
    sample: sMap.get(String(r.sampleId))?.name ?? String(r.sampleId),
    duration_sec: r.durationSec,
    latency_ms: r.latencyMs != null ? Math.round(r.latencyMs) : null,
    ...Object.fromEntries(
      timingKeys.map((k) => {
        const v = (r.timings as Record<string, number> | undefined)?.[k];
        return [`timing_${k.replace(/Ms$/, "_ms")}`, v == null ? null : Math.round(v)];
      })
    ),
    wer: r.refWords ? r.wer : null, // no reference → no accuracy score
    cer: r.refWords ? r.cer : null,
    cter: r.termCount ? (r.termErrors ?? 0) / r.termCount : null,
    clinical_terms: r.termCount ?? 0,
    clinical_term_errors: r.termErrors ?? 0,
    missed_terms: ((r.missedTerms ?? []) as MissedTerm[])
      .map((t) => (typeof t === "string" ? t : `${t.text} [${t.label}] -> ${t.heard == null ? "?" : t.heard || "(missing)"}`))
      .join("; "),
    ...Object.fromEntries(
      labels.flatMap((l) => {
        const s = r.termByLabel?.find((x) => x.label === l);
        return [
          [`cter_${l}`, s?.count ? (s.errors ?? 0) / s.count : null],
          [`terms_${l}`, s?.count ?? 0],
        ];
      })
    ),
    substitutions: r.substitutions,
    deletions: r.deletions,
    insertions: r.insertions,
    ref_words: r.refWords,
    reference: r.reference,
    hypothesis: r.hypothesis,
    norm_reference: r.normReference,
    norm_hypothesis: r.normHypothesis,
    error: r.error,
  }));
  const safe = run.name.replace(/[^\w\-]+/g, "_").slice(0, 60);
  if (format === "jsonl") {
    return new Response(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Content-Disposition": `attachment; filename="${safe}.jsonl"`,
      },
    });
  }
  const cols = Object.keys(rows[0] ?? { model: 0 });
  const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c as keyof typeof r])).join(","))].join("\n");
  return new Response(csv, {
    headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="${safe}.csv"` },
  });
});
