import { Types } from "mongoose";
import { handler } from "@/lib/api";
import { AsrModel, Result, Run, Sample } from "@/lib/schemas";

/**
 * Every clinical term a model got wrong, from scored results.
 *   ?run=<id>|all  (default: most recent run with clinical findings)
 *   ?model=<id>
 * Rows are grouped by (run, model, term, label, what the model wrote) with a count and the samples.
 */
export const GET = handler(async (req: Request) => {
  const params = new URL(req.url).searchParams;

  // Runs that have clinical findings scored (termCount > 0), newest first.
  const runIds = await Result.distinct("runId", { termCount: { $gt: 0 } });
  const runs = await Run.find({ _id: { $in: runIds } }, { name: 1, createdAt: 1, modelIds: 1 })
    .sort({ createdAt: -1 })
    .lean();
  const runParam = params.get("run");
  const runId = runParam === "all" ? null : runParam && Types.ObjectId.isValid(runParam) ? runParam : runs[0]?._id ? String(runs[0]._id) : null;
  if (!runs.length) return Response.json({ runs: [], models: [], run: null, rows: [], totals: [] });

  const match: Record<string, unknown> = { error: "", termCount: { $gt: 0 } };
  if (runId) match.runId = new Types.ObjectId(runId);
  const modelParam = params.get("model");
  if (modelParam && Types.ObjectId.isValid(modelParam)) match.modelId = new Types.ObjectId(modelParam);

  const [grouped, totals] = await Promise.all([
    Result.aggregate<{
      _id: { run: Types.ObjectId; model: Types.ObjectId; term: string; label: string; heard: string | null };
      count: number;
      samples: Types.ObjectId[];
    }>([
      { $match: { ...match, "missedTerms.0": { $exists: true } } },
      { $unwind: "$missedTerms" },
      {
        $project: {
          runId: 1,
          modelId: 1,
          sampleId: 1,
          // Older results stored plain strings without a label or "heard".
          term: { $cond: [{ $eq: [{ $type: "$missedTerms" }, "string"] }, "$missedTerms", "$missedTerms.text"] },
          label: { $ifNull: ["$missedTerms.label", "clinical_findings"] },
          heard: { $ifNull: ["$missedTerms.heard", null] },
        },
      },
      {
        $group: {
          _id: { run: "$runId", model: "$modelId", term: "$term", label: "$label", heard: "$heard" },
          count: { $sum: 1 },
          samples: { $addToSet: "$sampleId" },
        },
      },
      { $sort: { count: -1, "_id.term": 1 } },
      { $limit: 5000 },
    ]),
    Result.aggregate<{ _id: Types.ObjectId; terms: number; errors: number }>([
      { $match: match },
      { $group: { _id: "$modelId", terms: { $sum: "$termCount" }, errors: { $sum: { $ifNull: ["$termErrors", 0] } } } },
    ]),
  ]);

  const modelIds = [...new Set([...runs.flatMap((r) => r.modelIds.map(String)), ...totals.map((t) => String(t._id))])];
  const sampleIds = [...new Set(grouped.flatMap((g) => g.samples.map(String)))];
  const [models, samples] = await Promise.all([
    AsrModel.find({ _id: { $in: modelIds } }, { name: 1 }).lean(),
    Sample.find({ _id: { $in: sampleIds } }, { name: 1 }).lean(),
  ]);
  const modelName = new Map(models.map((m) => [String(m._id), m.name]));
  const sampleName = new Map(samples.map((s) => [String(s._id), s.name]));
  const runName = new Map(runs.map((r) => [String(r._id), r.name]));
  // Models to offer in the filter: those in the selected run (or all).
  const scopeModels = runId ? runs.find((r) => String(r._id) === runId)?.modelIds.map(String) ?? [] : modelIds;

  return Response.json({
    run: runId ?? "all",
    runs: runs.map((r) => ({ _id: r._id, name: r.name, createdAt: r.createdAt })),
    models: scopeModels.map((id) => ({ _id: id, name: modelName.get(id) ?? id })),
    totals: totals.map((t) => ({ modelId: t._id, modelName: modelName.get(String(t._id)) ?? String(t._id), terms: t.terms, errors: t.errors })),
    rows: grouped.map((g) => ({
      runId: g._id.run,
      runName: runName.get(String(g._id.run)) ?? "",
      modelId: g._id.model,
      modelName: modelName.get(String(g._id.model)) ?? String(g._id.model),
      term: g._id.term,
      label: g._id.label,
      heard: g._id.heard,
      count: g.count,
      samples: g.samples.map((id) => ({ _id: id, name: sampleName.get(String(id)) ?? String(id) })),
    })),
  });
});
