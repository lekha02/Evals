import { assertId, handler, HttpError, notFound } from "@/lib/api";
import { isTtsProvider, ttsConfigError } from "@/lib/tts";
import { deleteSample, isScenarioActive, scenarioConfigError, setScenarioValues, startScenarios, toFixture } from "@/lib/scenarios";
import { Sample, Scenario } from "@/lib/schemas";

type Ctx = RouteContext<"/api/scenarios/[id]">;

/** ?format=fixture downloads the portable test fixture (docs/e2e-form-fill-test-spec.md). */
export const GET = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const s = await Scenario.findById(id).populate("datasetId", "name").lean();
  if (!s) notFound();
  if (new URL(req.url).searchParams.get("format") === "fixture") {
    return new Response(JSON.stringify(toFixture(s), null, 2), {
      headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="scenario-${id}.json"` },
    });
  }
  return Response.json({ ...s, active: isScenarioActive(id) });
});

/**
 * body.action:
 *   resume     continue a failed/interrupted scenario (keeps the conversation if it was generated)
 *   regenerate write a new conversation and ground truth, then re-voice it (generated scenarios)
 *   reannotate redo the LLM ground truth of a provided transcript (keeps the audio)
 *   revoice    keep the conversation, synthesize the audio again (e.g. after changing voices)
 */
export const POST = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  const { action } = await req.json();
  const s = await Scenario.findById(id).lean();
  if (!s) notFound();
  if (isScenarioActive(id)) throw new HttpError(409, "This scenario is still being generated");
  const cfgErr = scenarioConfigError();
  if (cfgErr) throw new HttpError(400, cfgErr);
  if (action !== "reannotate") {
    const p = s.params as { ttsProvider?: unknown; linked?: boolean } | undefined;
    const ttsErr = p?.linked ? null : ttsConfigError(isTtsProvider(p?.ttsProvider) ? p.ttsProvider : "elevenlabs");
    if (ttsErr) throw new HttpError(400, ttsErr);
  }
  if (action === "reannotate" || (action === "regenerate" && (s.params as { source?: string })?.source === "provided")) {
    const own = (s.params as { ownFindings?: boolean; linked?: boolean })?.ownFindings || (s.params as { linked?: boolean })?.linked;
    await Scenario.updateOne({ _id: id }, { status: "queued", error: "", warnings: [], expected: [], extras: [], ...(own ? {} : { findings: [] }), "params.annotate": true, $unset: { refFill: 1 } });
  } else if (action === "regenerate") {
    await Scenario.updateOne({ _id: id }, { status: "queued", error: "", warnings: [], turns: [], reference: "", expected: [], extras: [], findings: [], $unset: { refFill: 1, "params.fillKeys": 1 } });
  } else if (action === "revoice") {
    if ((s.params as { linked?: boolean })?.linked) throw new HttpError(400, "This scenario uses an uploaded recording; it can't be re-voiced");
    if (!s.turns?.length) throw new HttpError(400, "No conversation yet: use resume");
    await Scenario.updateOne({ _id: id }, { status: "queued", error: "" });
  } else if (action === "resume") {
    if (s.status === "completed") throw new HttpError(400, "Scenario is already complete");
    await Scenario.updateOne({ _id: id }, { status: "queued", error: "" });
  } else throw new HttpError(400, "unknown action");
  startScenarios([id], 1);
  return Response.json({ ok: true });
});

/** body: { values: { fieldId: value | null } } — replace the ground truth by hand. Fields left out become empty. */
export const PATCH = handler(async (req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  if (isScenarioActive(id)) throw new HttpError(409, "This scenario is still being generated");
  const { values } = await req.json();
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new HttpError(400, "values must be an object of fieldId → value");
  try {
    return Response.json(await setScenarioValues(id, values));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});

/** Deletes the scenario and the dataset sample (audio) made from it. */
export const DELETE = handler(async (_req: Request, ctx: Ctx) => {
  const id = assertId((await ctx.params).id);
  if (isScenarioActive(id)) throw new HttpError(409, "This scenario is still being generated");
  const s = await Scenario.findById(id).lean();
  if (!s) notFound();
  // Linked to an uploaded sample: only unlink, keep the recording. Otherwise the audio was made for it: delete it too.
  if ((s.params as { linked?: boolean })?.linked) {
    if (s.sampleId) await Sample.updateOne({ _id: s.sampleId }, { $unset: { scenarioId: 1 } });
  } else if (s.sampleId) await deleteSample(String(s.sampleId));
  await Scenario.deleteOne({ _id: id });
  return Response.json({ ok: true });
});
