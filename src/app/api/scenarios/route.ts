import { Types } from "mongoose";
import { handler, HttpError, pageParams } from "@/lib/api";
import { CHALLENGES, createScenarios, isScenarioActive, scenarioConfigError, toFixture, type Challenge, type ScenarioParams } from "@/lib/scenarios";
import { Scenario } from "@/lib/schemas";
import { cleanFindings, type Finding } from "@/lib/findings";
import { parseTranscript, type Turn } from "@/lib/transcript";
import { isTtsProvider, toVoiceList, ttsConfigError, ttsDefaults } from "@/lib/tts";

/**
 * ?dataset=<id> filters; ?format=fixtures downloads completed scenarios as JSONL test fixtures.
 * ?page=&limit= → { items, total, busy }: one page (newest first), with field/extra/term counts computed in the
 * database, and whether any scenario is still being generated. Without page: the older plain list (≤ 500).
 */
export const GET = handler(async (req: Request) => {
  const q = new URL(req.url).searchParams;
  const dataset = q.get("dataset");
  if (q.get("format") === "fixtures") {
    const all = await Scenario.find({ ...(dataset ? { datasetId: dataset } : {}), status: "completed" }, { refFill: 0 }).sort({ createdAt: 1 }).lean();
    return new Response(all.map((s) => JSON.stringify(toFixture(s))).join("\n") + "\n", {
      headers: { "Content-Type": "application/x-ndjson", "Content-Disposition": `attachment; filename="scenarios${dataset ? `-${dataset}` : ""}.jsonl"` },
    });
  }
  const { paged, skip, limit, page } = pageParams(req.url);
  if (paged) {
    const match = dataset && Types.ObjectId.isValid(dataset) ? { datasetId: new Types.ObjectId(dataset) } : {};
    const [items, total, unfinished] = await Promise.all([
      Scenario.aggregate([
        { $match: match },
        { $sort: { createdAt: -1 } },
        { $skip: skip },
        { $limit: limit },
        {
          $project: {
            name: 1, status: 1, error: 1, warnings: 1, datasetId: 1, sampleId: 1, durationSec: 1, createdAt: 1,
            form: { name: "$form.name" },
            params: { targetMinutes: "$params.targetMinutes", seed: "$params.seed", source: "$params.source", linked: "$params.linked" },
            filledFields: { $size: { $filter: { input: { $ifNull: ["$expected", []] }, cond: { $ne: [{ $ifNull: ["$$this.value", null] }, null] } } } },
            totalFields: { $size: { $ifNull: ["$expected", []] } },
            extrasCount: { $size: { $ifNull: ["$extras", []] } },
            termCount: { $size: { $ifNull: ["$findings", []] } },
          },
        },
        { $lookup: { from: "datasets", localField: "datasetId", foreignField: "_id", as: "ds", pipeline: [{ $project: { name: 1 } }] } },
        { $set: { datasetId: { $first: "$ds" } } },
        { $unset: "ds" },
      ]),
      Scenario.countDocuments(match),
      Scenario.find({ ...match, status: { $nin: ["completed", "failed"] } }, { _id: 1 }).lean(),
    ]);
    return Response.json({
      items: items.map((s) => ({ ...s, active: isScenarioActive(String(s._id)) })),
      total,
      page,
      limit,
      busy: unfinished.some((s) => isScenarioActive(String(s._id))),
    });
  }
  const list = await Scenario.find(dataset ? { datasetId: dataset } : {}, { name: 1, status: 1, error: 1, warnings: 1, datasetId: 1, sampleId: 1, durationSec: 1, createdAt: 1, "form.name": 1, "params.targetMinutes": 1, "params.seed": 1, "params.source": 1, "params.linked": 1, expected: 1, extras: 1, findings: 1 })
    .sort({ createdAt: -1 })
    .limit(500)
    .populate("datasetId", "name")
    .lean();
  return Response.json(
    list.map(({ expected, extras, findings, ...s }) => ({
      ...s,
      active: isScenarioActive(String(s._id)),
      filledFields: (expected as { value: unknown }[]).filter((e) => e.value != null).length,
      totalFields: (expected as unknown[]).length,
      extrasCount: (extras as unknown[]).length,
      termCount: (findings as unknown[]).length,
    }))
  );
});

const clamp = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

/**
 * Generate scenarios in the background.
 * body: { formTemplateId, datasetId? | datasetName?, count, targetMinutes, coverage (0–1), extrasCount,
 *         mode?: "generate" | "provided", transcripts?: [{ name?, text | turns, values?: { fieldId: value } }],
 *         setting, language, notes, challenges[], scope ("all" | "scribe"), ttsProvider? ("elevenlabs" | "fish-openrouter" | "azure"),
 *         voices?: [Speaker 1 voice ID, Speaker 2 voice ID, …], ttsModel?, pauseMs?, seeds?: string[] }
 */
export const POST = handler(async (req: Request) => {
  const cfgErr = scenarioConfigError();
  if (cfgErr) throw new HttpError(400, cfgErr);
  const b = await req.json();
  if (!b.formTemplateId) throw new HttpError(400, "formTemplateId is required");
  const d = ttsDefaults(isTtsProvider(b.ttsProvider) ? b.ttsProvider : undefined);
  const ttsErr = ttsConfigError(d.provider);
  if (ttsErr) throw new HttpError(400, ttsErr);
  const params: ScenarioParams = {
    targetMinutes: clamp(b.targetMinutes, 1, 15, 7),
    coverage: clamp(b.coverage, 0, 1, 0.7),
    extrasCount: Math.round(clamp(b.extrasCount, 0, 20, 4)),
    setting: String(b.setting ?? "").slice(0, 500),
    language: String(b.language || "en").slice(0, 10),
    notes: String(b.notes ?? "").slice(0, 4000),
    challenges: (Array.isArray(b.challenges) ? b.challenges : []).filter((c: string): c is Challenge => c in CHALLENGES),
    voices: toVoiceList(b.voices).length ? toVoiceList(b.voices) : d.voices,
    ttsProvider: d.provider,
    ttsModel: String(d.provider === "azure" ? "" : b.ttsModel || d.model).slice(0, 100),
    pauseMs: clamp(b.pauseMs, 0, 3000, 350),
    scope: b.scope === "scribe" ? "scribe" : "all",
    annotate: !!b.annotate,
  };
  // Provided mode: the tester's own transcripts (one scenario each) instead of generated conversations.
  let transcripts: { name?: string; turns: Turn[]; values?: Record<string, unknown>; findings?: Finding[] }[] | undefined;
  if (b.mode === "provided") {
    const list = Array.isArray(b.transcripts) ? b.transcripts.slice(0, 50) : [];
    if (!list.length) throw new HttpError(400, "Add at least one transcript");
    transcripts = list.map((t: { name?: unknown; text?: unknown; turns?: unknown; values?: unknown; findings?: unknown }, i: number) => {
      let turns: Turn[];
      try {
        turns = parseTranscript(t.turns ? { turns: t.turns } : String(t.text ?? "")).turns;
      } catch (e) {
        throw new HttpError(400, `Transcript ${i + 1}: ${(e as Error).message}`);
      }
      const words = turns.reduce((n, x) => n + x.text.split(/\s+/).length, 0);
      if (!turns.length) throw new HttpError(400, `Transcript ${i + 1} is empty`);
      if (words > 6000) throw new HttpError(400, `Transcript ${i + 1} has ${words} words; the limit is 6000 (about 40 minutes)`);
      const values = t.values && typeof t.values === "object" && !Array.isArray(t.values) ? (t.values as Record<string, unknown>) : undefined;
      let findings: Finding[] | undefined;
      try {
        findings = t.findings ? cleanFindings(t.findings) : undefined;
      } catch (e) {
        throw new HttpError(400, `Transcript ${i + 1}: invalid clinical findings: ${(e as Error).message}`);
      }
      return { name: t.name ? String(t.name).slice(0, 200) : undefined, turns, values, findings };
    });
  }
  try {
    const out = await createScenarios({
      transcripts,
      formTemplateId: String(b.formTemplateId),
      datasetId: b.datasetId ? String(b.datasetId) : undefined,
      datasetName: b.datasetName ? String(b.datasetName) : undefined,
      count: Math.round(clamp(b.count, 1, 50, 1)),
      params,
      seeds: Array.isArray(b.seeds) ? b.seeds.map(String).filter(Boolean) : undefined,
    });
    return Response.json(out, { status: 201 });
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
