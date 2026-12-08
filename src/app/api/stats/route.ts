import { handler } from "@/lib/api";
import { COUNTS_PROJECTION, summaryFromCounts } from "@/lib/formfill";
import { AsrModel, Dataset, FormTemplate, Result, Run, Sample, Scenario } from "@/lib/schemas";

const LANG_LABEL: Record<string, string> = { en: "English", hi: "Hindi", te: "Telugu" };
const LANG_ORDER = ["en", "hi", "te"];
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
 *   languages    transcriptions per language (en / hi / te …). A sample's language is its scenario's
 *                (a dataset can mix languages), else its dataset's.
 *   leaderboard  per language (+ "all"): corpus WER / CER / CTER per ASR model over all its results
 *   formFill     per form template × language (+ "all"): form-fill metrics per ASR model
 */
// Stats scan every result, so they are computed at most once per TTL and shared by concurrent requests.
const TTL_MS = 30_000;
const g = globalThis as unknown as { __statsCache?: { at: number; promise: Promise<unknown> } };

export const GET = handler(async () => {
  const c = g.__statsCache;
  if (!c || Date.now() - c.at > TTL_MS) {
    const promise = computeStats();
    g.__statsCache = { at: Date.now(), promise };
    promise.catch(() => {
      if (g.__statsCache?.promise === promise) g.__statsCache = undefined; // don't cache failures
    });
  }
  return Response.json(await g.__statsCache!.promise);
});

async function computeStats() {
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
  const allSamples = await Sample.find({}, { datasetId: 1, scenarioId: 1, durationSec: 1 }).lean();
  const scLang = new Map(
    (await Scenario.find({ _id: { $in: allSamples.map((s) => s.scenarioId).filter(Boolean) } }, { "params.language": 1, formTemplateId: 1 }).lean()).map((s) => [
      String(s._id),
      { lang: String((s.params as { language?: string } | undefined)?.language || "").toLowerCase(), form: String(s.formTemplateId) },
    ])
  );
  const sampleLang = new Map<string, string>();
  const sampleForm = new Map<string, string>();
  const samplesByLang = new Map<string, { samples: number; sec: number }>(); // distinct audio clips in the datasets
  for (const s of allSamples) {
    const sc = s.scenarioId ? scLang.get(String(s.scenarioId)) : undefined;
    const lang = sc?.lang || dsLang.get(String(s.datasetId)) || "en";
    sampleLang.set(String(s._id), lang);
    const c = samplesByLang.get(lang) ?? { samples: 0, sec: 0 };
    c.samples++;
    c.sec += s.durationSec ?? 0;
    samplesByLang.set(lang, c);
    if (sc) sampleForm.set(String(s._id), sc.form);
  }
  const runsByLang = new Map<string, Set<string>>(); // a run counts once under every language it contains

  // ── transcription counts + error rates, summed in Mongo per (run, model, sample) ──
  const groups = await Result.aggregate<{ _id: { run: unknown; model: unknown; sample: unknown } } & Sums>([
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
  ]);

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
    const model = String(g._id.model);
    const tot = byLang.get(lang) ?? zero();
    add(tot, g);
    byLang.set(lang, tot);
    put(lang, model, g);
    put("all", model, g);
  }

  const languages = [...new Set([...samplesByLang.keys(), ...byLang.keys()])].sort(langSort).map((code) => {
    const s = byLang.get(code) ?? zero();
    const smp = samplesByLang.get(code) ?? { samples: 0, sec: 0 };
    return { code, label: langLabel(code), samples: smp.samples, sampleSec: smp.sec, transcriptions: s.transcriptions, failed: s.failed, audioSec: s.audioSec, runs: runsByLang.get(code)?.size ?? 0 };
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
  // Only the status counts, not the field values: a tenth of the data.
  const fills = await Result.find({ "formFill.counts": { $exists: true } }, { runId: 1, modelId: 1, sampleId: 1, ...COUNTS_PROJECTION }).lean();
  const formName = new Map(forms.map((f) => [String(f._id), f.name]));

  type Fill = Parameters<typeof summaryFromCounts>[2][number];
  const buckets = new Map<string, { form: string; lang: string; model: string; list: Fill[] }>();
  for (const r of fills) {
    const lang = sampleLang.get(String(r.sampleId));
    const formId = sampleForm.get(String(r.sampleId));
    if (!runIds.has(String(r.runId)) || !lang || !formId) continue;
    const form = formName.get(formId) ?? "(deleted form)";
    for (const l of [lang, "all"]) {
      const key = `${form}\u0000${l}\u0000${r.modelId}`;
      const b = buckets.get(key) ?? { form, lang: l, model: String(r.modelId), list: [] };
      b.list.push(r.formFill as unknown as Fill);
      buckets.set(key, b);
    }
  }
  const formFill: { form: string; lang: string; rows: ReturnType<typeof summaryFromCounts>[] }[] = [];
  for (const b of buckets.values()) {
    let grp = formFill.find((x) => x.form === b.form && x.lang === b.lang);
    if (!grp) formFill.push((grp = { form: b.form, lang: b.lang, rows: [] }));
    grp.rows.push(summaryFromCounts(modelName.get(b.model) ?? "(deleted model)", b.model, b.list));
  }
  formFill.sort((a, b) => a.form.localeCompare(b.form));

  const total = [...byLang.values()].reduce((a, s) => (add(a, s), a), zero());
  return {
    totals: {
      runs: runs.length,
      running: runs.filter((r) => r.status === "running" || r.status === "queued" || r.formFillStatus === "running" || r.judgeStatus === "running").length,
      models: models.length,
      datasets: datasets.length,
      samples: allSamples.length,
      sampleSec: allSamples.reduce((a, s) => a + (s.durationSec ?? 0), 0),
      transcriptions: total.transcriptions,
      failed: total.failed,
      audioSec: total.audioSec,
      formFills: fills.length,
    },
    languages,
    leaderboard,
    formFill,
  };
}
