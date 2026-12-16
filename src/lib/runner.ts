import { Types } from "mongoose";
import { connectDB } from "./db";
import { transcribe } from "./providers";
import { AsrModel, Result, Run, Sample, type AsrModelDoc, type SampleDoc } from "./schemas";
import type { Finding } from "./findings";
import { formFillConfigError, formFillRun } from "./formfill";
import { judgeConfigError, judgeRun } from "./judge";
import { pool } from "./pool";
import { scoreWithPython } from "./scorer";
import { hold, release } from "./liveness";
import { getObject } from "./storage";

/** Runs executing in this server process (in-memory; lost on restart → use "Resume"). */
const g = globalThis as unknown as { __activeRuns?: Set<string> };
const active: Set<string> = (g.__activeRuns ??= new Set());

export function isRunActive(id: string) {
  return active.has(id);
}

/** Fire-and-forget: start (or resume) a run in the background. */
export function startRun(runId: string) {
  if (active.has(runId)) return false;
  active.add(runId);
  hold(runId);
  executeRun(runId)
    .catch(async (e) => {
      console.error(`[run ${runId}]`, e);
      await Run.updateOne(
        { _id: runId },
        { status: "failed", error: String(e?.message || e), finishedAt: new Date() }
      ).catch(() => {});
    })
    .finally(() => {
      active.delete(runId);
      release(runId);
    });
  return true;
}

async function executeRun(runId: string) {
  await connectDB();
  const run = await Run.findById(runId);
  if (!run) throw new Error("Run not found");

  const models = (await AsrModel.find({ _id: { $in: run.modelIds } }).lean()) as AsrModelDoc[];
  const samples = (await Sample.find({ datasetId: run.datasetId }).sort({ name: 1 }).lean()) as SampleDoc[];
  if (!models.length) throw new Error("No models found for this run");
  if (!samples.length) throw new Error("Dataset has no samples");

  // Resume support: skip (model, sample) pairs that already succeeded.
  const doneKeys = new Set(
    (await Result.find({ runId, error: "" }, { modelId: 1, sampleId: 1 }).lean()).map(
      (r) => `${r.modelId}:${r.sampleId}`
    )
  );
  const tasks = models.flatMap((m) =>
    samples.filter((s) => !doneKeys.has(`${m._id}:${s._id}`)).map((s) => ({ m, s }))
  );

  await Run.updateOne(
    { _id: runId },
    {
      status: "running",
      error: "",
      cancelRequested: false,
      total: models.length * samples.length,
      done: doneKeys.size,
      failed: 0,
      startedAt: run.startedAt ?? new Date(),
      finishedAt: null,
    }
  );

  let cancelled = false;
  let lastCheck = 0;
  const checkCancel = async () => {
    if (Date.now() - lastCheck < 2000) return;
    lastCheck = Date.now();
    const r = await Run.findById(runId, { cancelRequested: 1 }).lean();
    if (r?.cancelRequested) cancelled = true;
  };

  // Small cache so each clip is downloaded once even with several models.
  const audioCache = new Map<string, Promise<Buffer>>();
  const getAudio = (s: SampleDoc) => {
    const k = String(s._id);
    if (!audioCache.has(k)) {
      if (audioCache.size > 32) audioCache.delete(audioCache.keys().next().value!);
      audioCache.set(k, getObject(s.audioKey));
    }
    return audioCache.get(k)!;
  };

  // Interleave models so each clip's audio is reused while cached.
  tasks.sort((a, b) => String(a.s._id).localeCompare(String(b.s._id)));

  await pool(
    tasks,
    run.concurrency || 1,
    async ({ m, s }) => {
      await checkCancel();
      if (cancelled) return;
      const base = { runId: run._id, modelId: m._id, sampleId: s._id, reference: s.reference, durationSec: s.durationSec };
      try {
        const data = await getAudio(s);
        const t0 = performance.now();
        const out = await transcribe(m, { data, filename: s.name, mimeType: s.mimeType });
        const latencyMs = performance.now() - t0;
        await Result.updateOne(
          { runId: run._id, modelId: m._id, sampleId: s._id },
          { $set: { ...base, hypothesis: out.text, latencyMs, timings: out.timings ?? null, error: "", raw: out.raw ?? null } },
          { upsert: true }
        );
        await Run.updateOne({ _id: runId }, { $inc: { done: 1 } });
      } catch (e) {
        await Result.updateOne(
          { runId: run._id, modelId: m._id, sampleId: s._id },
          { $set: { ...base, hypothesis: "", error: String((e as Error)?.message || e).slice(0, 2000) } },
          { upsert: true }
        );
        await Run.updateOne({ _id: runId }, { $inc: { done: 1, failed: 1 } });
      }
    },
    () => cancelled
  );

  // Score every successful transcription in one batch with scripts/score.py.
  // If that fails, the transcripts are kept and the run can be rescored later.
  let scorerWarning = "";
  try {
    await rescoreWithPython(runId);
  } catch (e) {
    scorerWarning = scorerError(e);
  }
  // Optional LLM-as-a-judge pass over the scored transcripts (needs the normalized text from scoring).
  if (run.judge && !scorerWarning && !cancelled) {
    const cfgErr = judgeConfigError();
    if (cfgErr) await Run.updateOne({ _id: runId }, { judgeStatus: "failed", judgeError: cfgErr });
    else await judgeRun(runId).catch((e) => Run.updateOne({ _id: runId }, { judgeStatus: "failed", judgeError: String(e?.message || e) }));
  }
  // Optional form fill (transcript → structured form) for samples generated from scenarios.
  if (run.formFill && !cancelled) {
    const cfgErr = formFillConfigError();
    if (cfgErr) await Run.updateOne({ _id: runId }, { formFillStatus: "failed", formFillError: cfgErr });
    else await formFillRun(runId).catch((e) => Run.updateOne({ _id: runId }, { formFillStatus: "failed", formFillError: String(e?.message || e) }));
  }
  const summary = await computeSummary(runId);
  const final = await Run.findById(runId, { done: 1, failed: 1, total: 1 }).lean();
  const allFailed = !!final && final.failed > 0 && final.failed === final.done;
  const firstErr = allFailed ? await Result.findOne({ runId, error: { $ne: "" } }, { error: 1 }).lean() : null;
  await Run.updateOne(
    { _id: runId },
    {
      status: cancelled ? "cancelled" : allFailed ? "failed" : "completed",
      error: firstErr ? `All transcriptions failed. First error: ${firstErr.error}` : scorerWarning,
      summary,
      finishedAt: new Date(),
    }
  );
}

function scorerError(e: unknown) {
  return `Scoring failed, so WER/CER are missing. Install the scorer with: python3 -m venv .venv && .venv/bin/pip install -r scripts/requirements.txt, then rescore the run. Details: ${String((e as Error)?.message || e).slice(-300)}`;
}

/** Re-run scripts/score.py over a finished run's transcripts and refresh its summary. */
export async function rescoreRun(runId: string) {
  let error = "";
  try {
    await rescoreWithPython(runId);
  } catch (e) {
    error = scorerError(e);
  }
  await Run.updateOne({ _id: runId }, { summary: await computeSummary(runId), ...(error ? { error } : {}) });
  if (error) throw new Error(error);
}

async function rescoreWithPython(runId: string) {
  const results = await Result.find({ runId, error: "" }, { reference: 1, hypothesis: 1, sampleId: 1 }).lean();
  if (!results.length) return;
  // Annotated clinical findings per sample, for CTER.
  const withFindings = await Sample.find(
    { _id: { $in: [...new Set(results.map((r) => String(r.sampleId)))] }, "findings.0": { $exists: true } },
    { findings: 1 }
  ).lean();
  const findingsBySample = new Map(withFindings.map((s) => [String(s._id), s.findings as unknown as Finding[]]));
  const scores = await scoreWithPython(
    results.map((r) => ({
      id: String(r._id),
      ref: r.reference ?? "",
      hyp: r.hypothesis ?? "",
      findings: findingsBySample.get(String(r.sampleId)),
    }))
  );
  await Result.bulkWrite(
    [...scores].map(([id, s]) => ({ updateOne: { filter: { _id: new Types.ObjectId(id) }, update: { $set: s } } }))
  );
}

/** Corpus-level metrics per model (same aggregation as the Open ASR Leaderboard). */
export async function computeSummary(runId: string) {
  const run = await Run.findById(runId).lean();
  if (!run) return [];
  const models = await AsrModel.find({ _id: { $in: run.modelIds } }, { name: 1 }).lean();
  const rows = await Result.aggregate([
    { $match: { runId: new Types.ObjectId(runId) } },
    {
      $group: {
        _id: "$modelId",
        samples: { $sum: 1 },
        errors: { $sum: { $cond: [{ $ne: ["$error", ""] }, 1, 0] } },
        // Accuracy only counts clips that have a reference (refWords > 0); clips without one
        // still count toward speed/latency below.
        wordErrors: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ["$error", ""] }, { $gt: ["$refWords", 0] }] },
              { $add: ["$substitutions", "$deletions", "$insertions"] },
              0,
            ],
          },
        },
        refWords: { $sum: { $cond: [{ $eq: ["$error", ""] }, "$refWords", 0] } },
        charErrors: {
          $sum: { $cond: [{ $and: [{ $eq: ["$error", ""] }, { $gt: ["$refChars", 0] }] }, "$charErrors", 0] },
        },
        refChars: { $sum: { $cond: [{ $eq: ["$error", ""] }, "$refChars", 0] } },
        termErrors: { $sum: { $cond: [{ $eq: ["$error", ""] }, { $ifNull: ["$termErrors", 0] }, 0] } },
        termCount: { $sum: { $cond: [{ $eq: ["$error", ""] }, { $ifNull: ["$termCount", 0] }, 0] } },
        scored: { $sum: { $cond: [{ $and: [{ $eq: ["$error", ""] }, { $gt: ["$refWords", 0] }] }, 1, 0] } },
        latencyMs: { $sum: { $cond: [{ $eq: ["$error", ""] }, "$latencyMs", 0] } },
        audioSec: { $sum: { $cond: [{ $eq: ["$error", ""] }, "$durationSec", 0] } },
        ok: { $sum: { $cond: [{ $eq: ["$error", ""] }, 1, 0] } },
        // LLM judge: only results that have a judgement.
        judged: { $sum: { $cond: [{ $and: [{ $eq: ["$error", ""] }, { $ne: [{ $type: "$judge.score" }, "missing"] }] }, 1, 0] } },
        judgeScoreSum: { $sum: { $cond: [{ $eq: ["$error", ""] }, { $ifNull: ["$judge.score", 0] }, 0] } },
        judgedEdits: { $sum: { $cond: [{ $eq: ["$error", ""] }, { $ifNull: ["$judge.judgedEdits", 0] }, 0] } },
        judgedRefWords: {
          $sum: { $cond: [{ $and: [{ $eq: ["$error", ""] }, { $ne: [{ $type: "$judge.score" }, "missing"] }] }, "$refWords", 0] },
        },
        meaningPreserved: { $sum: { $cond: [{ $and: [{ $eq: ["$error", ""] }, { $eq: ["$judge.meaningPreserved", true] }] }, 1, 0] } },
        judgeMinor: { $sum: { $cond: [{ $eq: ["$error", ""] }, { $ifNull: ["$judge.minor", 0] }, 0] } },
        judgeMajor: { $sum: { $cond: [{ $eq: ["$error", ""] }, { $ifNull: ["$judge.major", 0] }, 0] } },
        judgeCritical: { $sum: { $cond: [{ $eq: ["$error", ""] }, { $ifNull: ["$judge.critical", 0] }, 0] } },
      },
    },
  ]);
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  // CTER per finding label (clinical_findings, drugs, advices…).
  const labelRows: { _id: { model: Types.ObjectId; label: string }; count: number; errors: number }[] = await Result.aggregate([
    { $match: { runId: new Types.ObjectId(runId), error: "" } },
    { $unwind: "$termByLabel" },
    {
      $group: {
        _id: { model: "$modelId", label: "$termByLabel.label" },
        count: { $sum: "$termByLabel.count" },
        errors: { $sum: "$termByLabel.errors" },
      },
    },
    { $sort: { "_id.label": 1 } },
  ]);
  return models.map((m) => {
    const r = byId.get(String(m._id));
    return {
      modelId: m._id,
      modelName: m.name,
      samples: r?.samples ?? 0,
      errorCount: r?.errors ?? 0,
      wer: r?.refWords ? r.wordErrors / r.refWords : null,
      cer: r?.refChars ? r.charErrors / r.refChars : null,
      cter: r?.termCount ? r.termErrors / r.termCount : null,
      termCount: r?.termCount ?? 0,
      cterByLabel: labelRows
        .filter((l) => String(l._id.model) === String(m._id) && l.count > 0)
        .map((l) => ({ label: l._id.label, count: l.count, errors: l.errors, cter: l.errors / l.count })),
      rtfx: r?.latencyMs ? r.audioSec / (r.latencyMs / 1000) : null,
      avgLatencyMs: r?.ok ? r.latencyMs / r.ok : null,
      totalAudioSec: r?.audioSec ?? 0,
      scoredSamples: r?.scored ?? 0, // samples with a reference (used for WER/CER)
      judgedSamples: r?.judged ?? 0,
      judgeScore: r?.judged ? r.judgeScoreSum / r.judged : null,
      jwer: r?.judgedRefWords ? r.judgedEdits / r.judgedRefWords : null,
      meaningPreserved: r?.judged ? r.meaningPreserved / r.judged : null,
      judgeMinor: r?.judgeMinor ?? 0,
      judgeMajor: r?.judgeMajor ?? 0,
      judgeCritical: r?.judgeCritical ?? 0,
    };
  });
}
