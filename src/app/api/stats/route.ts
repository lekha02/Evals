import mongoose from "mongoose";
import { after } from "next/server";
import { handler } from "@/lib/api";
import { COUNTS_PROJECTION, HAS_FILL, litesOf, sortFillModels, summaryFromCounts, type FormFillResult, type Lite } from "@/lib/formfill";
import { goldenLite, type GoldenLite } from "@/lib/goldenFill";
import { elevenLabsSttPerMinute, llmCost, llmPrices } from "@/lib/pricing";
import { AsrModel, Dataset, FormTemplate, Result, Run, Sample, Scenario } from "@/lib/schemas";

const LANG_LABEL: Record<string, string> = { en: "English", hi: "Hindi", te: "Telugu", bn: "Bengali", ta: "Tamil" };
const LANG_ORDER = ["en", "hi", "te", "bn", "ta"];
const langLabel = (c: string) => LANG_LABEL[c] ?? c.toUpperCase();
const langSort = (a: string, b: string) => {
  const i = LANG_ORDER.indexOf(a), j = LANG_ORDER.indexOf(b);
  return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || a.localeCompare(b);
};

type Sums = { transcriptions: number; failed: number; audioSec: number; scored: number; wordErrors: number; refWords: number; charErrors: number; refChars: number; termErrors: number; termCount: number };
const zero = (): Sums => ({ transcriptions: 0, failed: 0, audioSec: 0, scored: 0, wordErrors: 0, refWords: 0, charErrors: 0, refChars: 0, termErrors: 0, termCount: 0 });
const add = (a: Sums, b: Sums) => {
  for (const k of Object.keys(a) as (keyof Sums)[]) a[k] += b[k];
};
const rate = (num: number, den: number) => (den > 0 ? num / den : null);

/**
 * Dashboard across every run:
 *   languages    samples tested in runs + transcriptions per language (en / hi / te …). A sample's language is
 *                its scenario's (a dataset can mix languages), else its dataset's. Samples only in datasets
 *                (never run) are not counted.
 *   leaderboard  per language (+ "all"): corpus WER / CER / CTER per ASR model over all its results
 *   formFill     per form template × language (+ "all"): form-fill metrics per fill model × ASR model
 *   goldenFill   per form template × language (+ "all"): form-fill metrics per fill model, filled from the golden
 *                (ground-truth) transcript instead of an ASR transcript (src/lib/goldenFill.ts)
 *   cost         per language (+ "all"): estimated USD per audio minute, ElevenLabs STT + each fill model, from the
 *                tokens the fills actually used (src/lib/pricing.ts for the prices)
 */
// Stats scan every result (several seconds), so the finished numbers are kept in two places:
//   - this instance's memory, for TTL_MS;
//   - a snapshot document in Mongo, shared by every server instance. On Vercel each new instance starts with
//     empty memory, so without it most visits would recompute from scratch.
// A snapshot older than TTL_MS is still returned at once (the dashboard is never blocked on it) and recomputed
// after the response, so the next visit sees fresh numbers. Only the very first visit ever waits.
const TTL_MS = 30_000;
// Bump when the shape of the stats changes. Servers still on older code (another deployment, a teammate's
// local server) share the same Mongo, and would otherwise overwrite the snapshot with their old shape.
const STATS_VERSION = 5; // 2: form fill per fill model; 3: cost per audio minute; 4: sample counts = samples tested in runs; 5: golden fill
const SNAPSHOT_ID = `dashboard-v${STATS_VERSION}`;
type Stats = Awaited<ReturnType<typeof computeStats>>;
const g = globalThis as unknown as { __statsMem?: { v?: number; at: number; data: Stats }; __statsRefresh?: { v: number; promise: Promise<Stats> } };

const snapshots = () => mongoose.connection.db!.collection<{ _id: string; at: Date; data: Stats }>("stats_cache");

/** Recompute, save the snapshot, update memory. Concurrent callers share one computation. */
function refresh(): Promise<Stats> {
  // (A computation started by older code before a hot reload has the old shape: start a new one.)
  if (g.__statsRefresh?.v !== STATS_VERSION) {
    const run = { v: STATS_VERSION } as { v: number; promise: Promise<Stats> };
    run.promise = (async () => {
      try {
        const data = await computeStats();
        const at = new Date();
        g.__statsMem = { v: STATS_VERSION, at: at.getTime(), data };
        await snapshots().updateOne({ _id: SNAPSHOT_ID }, { $set: { at, data } }, { upsert: true });
        return data;
      } finally {
        if (g.__statsRefresh === run) g.__statsRefresh = undefined;
      }
    })();
    g.__statsRefresh = run;
  }
  return g.__statsRefresh.promise;
}

export const GET = handler(async () => {
  const mem = g.__statsMem;
  if (mem?.v === STATS_VERSION && Date.now() - mem.at <= TTL_MS) return Response.json(mem.data);

  const snap = await snapshots().findOne({ _id: SNAPSHOT_ID });
  if (!snap) return Response.json(await refresh()); // first visit ever: nothing to show yet

  if (Date.now() - snap.at.getTime() > TTL_MS) {
    after(() => refresh().catch((e) => console.error("stats refresh failed", e)));
  } else {
    g.__statsMem = { v: STATS_VERSION, at: snap.at.getTime(), data: snap.data };
  }
  return Response.json(snap.data);
});

async function computeStats() {
  // The two Result scans are the slow part: start them first and let everything else run alongside.
  const groupsP = Result.aggregate<{ _id: { run: unknown; model: unknown; sample: unknown } } & Sums>([
    {
      $group: {
        _id: { run: "$runId", model: "$modelId", sample: "$sampleId" },
        transcriptions: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, 0, 1] } },
        audioSec: { $sum: { $ifNull: ["$durationSec", 0] } },
        scored: { $sum: { $cond: [{ $and: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, { $gt: ["$refWords", 0] }] }, 1, 0] } },
        wordErrors: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, { $add: [{ $ifNull: ["$substitutions", 0] }, { $ifNull: ["$deletions", 0] }, { $ifNull: ["$insertions", 0] }] }, 0] } },
        refWords: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, { $ifNull: ["$refWords", 0] }, 0] } },
        charErrors: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, { $ifNull: ["$charErrors", 0] }, 0] } },
        refChars: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, { $ifNull: ["$refChars", 0] }, 0] } },
        termErrors: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, { $ifNull: ["$termErrors", 0] }, 0] } },
        termCount: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$error", ""] }, ""] }, { $ifNull: ["$termCount", 0] }, 0] } },
      },
    },
  ]).exec();
  // Form fill: only the status counts per fill model, not the field values (a tenth of the data).
  const fillsP = Result.find(HAS_FILL, { runId: 1, modelId: 1, sampleId: 1, ...COUNTS_PROJECTION }).lean().exec();
  // Samples → their scenarios, alongside the scans.
  const samplesP = Sample.find({}, { datasetId: 1, scenarioId: 1, durationSec: 1 })
    .lean()
    .exec()
    .then(async (allSamples) => ({
      allSamples,
      scenarios: await Scenario.find({ _id: { $in: allSamples.map((s) => s.scenarioId).filter(Boolean) } }, { "params.language": 1, formTemplateId: 1 }).lean(),
    }));
  // Don't leave a rejection unhandled if an earlier await throws first.
  // (.exec() above: a Mongoose query runs again each time it is awaited; a promise runs once.)
  // Golden-transcript fills: light counts per fill model on each scenario (independent of runs).
  const goldenP = goldenFills();
  for (const p of [groupsP, fillsP, samplesP, goldenP]) p.catch(() => {});

  const [models, datasets, runs, forms] = await Promise.all([
    AsrModel.find({}, { name: 1 }).lean(),
    Dataset.find({}, { language: 1 }).lean(),
    Run.find({}, { datasetId: 1, status: 1, formFillStatus: 1, judgeStatus: 1 }).lean(),
    FormTemplate.find({}, { name: 1 }).lean(),
  ]);
  const modelName = new Map(models.map((m) => [String(m._id), m.name]));
  const dsLang = new Map(datasets.map((d) => [String(d._id), (d.language || "en").toLowerCase()]));
  const runIds = new Set(runs.map((r) => String(r._id)));

  // Language per sample: the scenario's language, else the dataset's.
  const { allSamples, scenarios } = await samplesP;
  const scLang = new Map(
    scenarios.map((s) => [
      String(s._id),
      { lang: String((s.params as { language?: string } | undefined)?.language || "").toLowerCase(), form: String(s.formTemplateId) },
    ])
  );
  const sampleLang = new Map<string, string>();
  const sampleForm = new Map<string, string>();
  const sampleSec = new Map(allSamples.map((s) => [String(s._id), s.durationSec ?? 0]));
  for (const s of allSamples) {
    const sc = s.scenarioId ? scLang.get(String(s.scenarioId)) : undefined;
    const lang = sc?.lang || dsLang.get(String(s.datasetId)) || "en";
    sampleLang.set(String(s._id), lang);
    if (sc) sampleForm.set(String(s._id), sc.form);
  }
  // Distinct samples tested in (existing) runs, per language: a sample run by several models or runs counts once.
  const testedByLang = new Map<string, Set<string>>();
  const testedAll = new Set<string>();
  const runsByLang = new Map<string, Set<string>>(); // a run counts once under every language it contains

  // ── transcription counts + error rates, summed in Mongo per (run, model, sample) ──
  const groups = await groupsP;

  const byLang = new Map<string, Sums>();
  const byLangModel = new Map<string, Map<string, Sums>>(); // lang ("all" too) → model → sums
  const put = (lang: string, model: string, s: Sums) => {
    const m = byLangModel.get(lang) ?? new Map<string, Sums>();
    byLangModel.set(lang, m);
    const cur = m.get(model) ?? zero();
    add(cur, s);
    m.set(model, cur);
  };
  for (const g of groups) {
    const run = String(g._id.run);
    if (!runIds.has(run)) continue; // results of a deleted run
    const lang = sampleLang.get(String(g._id.sample)) ?? "en";
    runsByLang.set(lang, (runsByLang.get(lang) ?? new Set()).add(run));
    testedByLang.set(lang, (testedByLang.get(lang) ?? new Set()).add(String(g._id.sample)));
    testedAll.add(String(g._id.sample));
    const model = String(g._id.model);
    const tot = byLang.get(lang) ?? zero();
    add(tot, g);
    byLang.set(lang, tot);
    put(lang, model, g);
    put("all", model, g);
  }

  const secOf = (ids: Iterable<string>) => [...ids].reduce((a, id) => a + (sampleSec.get(id) ?? 0), 0);
  const languages = [...byLang.keys()].sort(langSort).map((code) => {
    const s = byLang.get(code) ?? zero();
    const tested = testedByLang.get(code) ?? new Set<string>();
    return { code, label: langLabel(code), samples: tested.size, sampleSec: secOf(tested), transcriptions: s.transcriptions, failed: s.failed, audioSec: s.audioSec, runs: runsByLang.get(code)?.size ?? 0 };
  });

  const leaderboard = Object.fromEntries(
    [...byLangModel.entries()].map(([lang, m]) => [
      lang,
      [...m.entries()].map(([id, s]) => ({
        modelId: id,
        name: modelName.get(id) ?? "(deleted model)",
        transcriptions: s.transcriptions,
        audioSec: s.audioSec,
        wer: rate(s.wordErrors, s.refWords),
        cer: rate(s.charErrors, s.refChars),
        cter: rate(s.termErrors, s.termCount),
        termCount: s.termCount,
      })),
    ])
  );

  // ── form fill per form template × language × model ──
  const fills = await fillsP;
  const formName = new Map(forms.map((f) => [String(f._id), f.name]));

  // One bucket per form × language × fill model × ASR model. A transcript filled by two fill models counts once
  // under each, so the models are compared on their own fills.
  const buckets = new Map<string, { form: string; lang: string; fillModel: string; model: string; list: Lite[] }>();
  let formFills = 0;
  // Cost: per language (+ "all") × fill model, the tokens and audio of the fills that recorded their usage.
  type CostSums = { fills: number; allAudioSec: number; measured: number; estimated: number; audioSec: number; input: number; cachedInput: number; output: number };
  const costBy = new Map<string, Map<string, CostSums>>();
  for (const r of fills) {
    const lang = sampleLang.get(String(r.sampleId));
    const formId = sampleForm.get(String(r.sampleId));
    if (!runIds.has(String(r.runId)) || !lang || !formId) continue;
    const form = formName.get(formId) ?? "(deleted form)";
    for (const lite of litesOf(r)) {
      formFills++;
      for (const l of [lang, "all"]) {
        const m = costBy.get(l) ?? new Map<string, CostSums>();
        costBy.set(l, m);
        const c = m.get(lite.model) ?? { fills: 0, allAudioSec: 0, measured: 0, estimated: 0, audioSec: 0, input: 0, cachedInput: 0, output: 0 };
        m.set(lite.model, c);
        c.fills++;
        const sec = sampleSec.get(String(r.sampleId)) ?? 0;
        c.allAudioSec += sec;
        if (lite.usage && sec > 0) {
          c.measured++; // fills with usage: measured, or estimated (backfilled)
          if (lite.usage.estimated) c.estimated++;
          c.audioSec += sec;
          c.input += lite.usage.input;
          c.cachedInput += lite.usage.cachedInput ?? 0;
          c.output += lite.usage.output;
        }
      }
      for (const l of [lang, "all"]) {
        const key = `${form}\u0000${l}\u0000${lite.model}\u0000${r.modelId}`;
        const b = buckets.get(key) ?? { form, lang: l, fillModel: lite.model, model: String(r.modelId), list: [] };
        b.list.push(lite);
        buckets.set(key, b);
      }
    }
  }
  type Row = ReturnType<typeof summaryFromCounts> & { fillModel: string };
  const formFill: { form: string; lang: string; fillModels: string[]; rows: Row[] }[] = [];
  for (const b of buckets.values()) {
    let grp = formFill.find((x) => x.form === b.form && x.lang === b.lang);
    if (!grp) formFill.push((grp = { form: b.form, lang: b.lang, fillModels: [], rows: [] }));
    grp.rows.push({ ...summaryFromCounts(modelName.get(b.model) ?? "(deleted model)", b.model, b.list), fillModel: b.fillModel });
  }
  for (const grp of formFill) grp.fillModels = sortFillModels([...new Set(grp.rows.map((r) => r.fillModel))]);
  formFill.sort((a, b) => a.form.localeCompare(b.form));

  // ── golden-transcript form fill per form template × language × fill model ──
  const golden = await goldenP;
  const goldenBuckets = new Map<string, { form: string; lang: string; fillModel: string; list: GoldenLite[] }>();
  let goldenFillCount = 0;
  for (const sc of golden) {
    const lang = String(sc.params?.language || "").toLowerCase() || dsLang.get(String(sc.datasetId)) || "en";
    const form = formName.get(String(sc.formTemplateId)) ?? "(deleted form)";
    for (const lite of sc.lites) {
      goldenFillCount++;
      for (const l of [lang, "all"]) {
        const key = `${form}\u0000${l}\u0000${lite.model}`;
        const b = goldenBuckets.get(key) ?? { form, lang: l, fillModel: lite.model, list: [] };
        b.list.push(lite);
        goldenBuckets.set(key, b);
      }
    }
  }
  type GoldenRow = ReturnType<typeof summaryFromCounts> & { fillModel: string; baseline: number };
  const goldenFill: { form: string; lang: string; rows: GoldenRow[] }[] = [];
  for (const b of goldenBuckets.values()) {
    let grp = goldenFill.find((x) => x.form === b.form && x.lang === b.lang);
    if (!grp) goldenFill.push((grp = { form: b.form, lang: b.lang, rows: [] }));
    grp.rows.push({
      ...summaryFromCounts(b.fillModel, b.fillModel, b.list),
      fillModel: b.fillModel,
      baseline: b.list.filter((l) => l.groundTruth === "reference_fill").length, // graded vs the reference fill (no ground truth)
    });
  }
  for (const grp of goldenFill) {
    const order = sortFillModels(grp.rows.map((r) => r.fillModel));
    grp.rows.sort((a, b) => order.indexOf(a.fillModel) - order.indexOf(b.fillModel));
  }
  goldenFill.sort((a, b) => a.form.localeCompare(b.form));

  const prices = llmPrices();
  const sttPerMin = elevenLabsSttPerMinute();
  const cost = Object.fromEntries(
    [...costBy.entries()].map(([lang, m]) => [
      lang,
      sortFillModels([...m.keys()]).map((fillModel) => {
        const c = m.get(fillModel)!;
        const min = c.audioSec / 60;
        const price = prices[fillModel] ?? null;
        const llm = price && c.measured ? llmCost({ input: c.input, cachedInput: c.cachedInput, output: c.output }, price) : null; // USD for all measured fills
        const llmPerMin = llm != null && min > 0 ? llm / min : null;
        return {
          fillModel,
          fills: c.fills,
          measured: c.measured,
          estimated: c.estimated,
          allAudioSec: c.allAudioSec,
          // every fill's audio at the per-minute rate (fills without usage are assumed to cost the same per minute)
          totalCost: llmPerMin != null ? (llmPerMin + sttPerMin) * (c.allAudioSec / 60) : null,
          audioSec: c.audioSec,
          tokensPerMin: min > 0 ? { input: c.input / min, cachedInput: c.cachedInput / min, output: c.output / min } : null,
          price,
          llmPerMin,
          sttPerMin,
          totalPerMin: llmPerMin != null ? llmPerMin + sttPerMin : null,
          llmPerFill: llm != null ? llm / c.measured : null,
        };
      }),
    ])
  );

  const total = [...byLang.values()].reduce((a, s) => (add(a, s), a), zero());
  return {
    totals: {
      runs: runs.length,
      running: runs.filter((r) => r.status === "running" || r.status === "queued" || r.formFillStatus === "running" || r.judgeStatus === "running").length,
      models: models.length,
      datasets: datasets.length,
      samples: testedAll.size,
      sampleSec: secOf(testedAll),
      transcriptions: total.transcriptions,
      failed: total.failed,
      audioSec: total.audioSec,
      formFills,
      goldenFills: goldenFillCount,
    },
    languages,
    leaderboard,
    formFill,
    goldenFill,
    cost,
    sttPerMin,
  };
}

/**
 * Every scenario's golden fills as light counts (goldenFillLite). A fill stored before goldenFillLite existed only
 * has the full goldenFillBy entry: those (only those) are read in full and reduced here.
 */
async function goldenFills() {
  type Sc = { _id: unknown; datasetId: unknown; formTemplateId: unknown; params?: { language?: string }; goldenFillLite?: Record<string, GoldenLite>; byKeys: string[] };
  const list = await Scenario.aggregate<Sc>([
    { $match: { goldenFillBy: { $exists: true } } },
    {
      $project: {
        datasetId: 1,
        formTemplateId: 1,
        "params.language": 1,
        goldenFillLite: 1,
        byKeys: { $map: { input: { $objectToArray: { $ifNull: ["$goldenFillBy", {}] } }, in: "$$this.k" } },
      },
    },
  ]);
  const missing = list.flatMap((sc) => sc.byKeys.filter((k) => !sc.goldenFillLite?.[k]).map((k) => ({ sc, k })));
  if (missing.length) {
    const full = await Scenario.find(
      { _id: { $in: [...new Set(missing.map((m) => m.sc._id))] } },
      Object.fromEntries([...new Set(missing.map((m) => m.k))].map((k) => [`goldenFillBy.${k}`, 1]))
    ).lean();
    const byId = new Map(full.map((f) => [String(f._id), (f as { goldenFillBy?: Record<string, FormFillResult> }).goldenFillBy ?? {}]));
    for (const { sc, k } of missing) {
      const ff = byId.get(String(sc._id))?.[k];
      if (ff?.counts) (sc.goldenFillLite ??= {})[k] = goldenLite(ff);
    }
  }
  return list.map((sc) => ({ ...sc, lites: Object.values(sc.goldenFillLite ?? {}).filter((l) => l?.model && l.counts) }));
}
