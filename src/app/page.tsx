"use client";

import Link from "next/link";
import { Fragment, useState } from "react";
import { Button, Card, ErrorNote, PageHeader, cx, fmt, tdCls, thCls, useApi } from "@/components/ui";

type LangStat = { code: string; label: string; samples: number; sampleSec: number; transcriptions: number; failed: number; audioSec: number; runs: number };
type Board = { modelId: string; name: string; transcriptions: number; audioSec: number; wer: number | null; cer: number | null; cter: number | null; termCount: number };
type FillRow = { fillModel: string; name: string; modelId: string; transcripts: number; fields: number; accuracy: number | null; recall: number | null; correct: number; partial: number; incorrect: number; missed: number; hallucinated: number; correctEmpty: number };
type GoldenRow = FillRow & { baseline: number };
type CostRow = {
  fillModel: string;
  fills: number;
  measured: number;
  estimated?: number;
  audioSec: number;
  allAudioSec?: number;
  totalCost?: number | null;
  tokensPerMin: { input: number; cachedInput: number; output: number } | null;
  price: { input: number; cachedInput: number; output: number } | null;
  llmPerMin: number | null;
  sttPerMin: number;
  totalPerMin: number | null;
  llmPerFill: number | null;
};
type Stats = {
  totals: { runs: number; running: number; models: number; datasets: number; samples: number; sampleSec: number; transcriptions: number; failed: number; audioSec: number; formFills: number; goldenFills?: number };
  languages: LangStat[];
  leaderboard: Record<string, Board[]>;
  formFill: { form: string; lang: string; fillModels?: string[]; rows: FillRow[] }[];
  goldenFill?: { form: string; lang: string; rows: GoldenRow[] }[];
  cost?: Record<string, CostRow[]>;
  sttPerMin?: number;
};

const METRICS = [
  { key: "wer", title: "Word error rate (WER)", hint: "Word edits ÷ reference words, over every transcript of the model" },
  { key: "cer", title: "Character error rate (CER)", hint: "Character edits ÷ reference characters" },
  { key: "cter", title: "Clinical term error rate (CTER)", hint: "Clinical terms missed or misheard ÷ clinical terms in the references" },
] as const;

const n = (v: number) => v.toLocaleString();

export default function Dashboard() {
  const { data, error } = useApi<Stats>("/api/stats", 15000);
  const [lang, setLang] = useState("all");
  const t = data?.totals;
  const langs = data?.languages ?? [];
  const board = data?.leaderboard[lang] ?? [];
  const fills = (data?.formFill ?? []).filter((f) => f.lang === lang);
  const golden = (data?.goldenFill ?? []).filter((f) => f.lang === lang);
  const langName = lang === "all" ? "all languages" : langs.find((l) => l.code === lang)?.label ?? lang;

  return (
    <>
      <PageHeader
        title="Dashboard"
        sub={
          t ? (
            <>
              Across all <Link className="text-indigo-600 hover:underline dark:text-indigo-400" href="/runs">{n(t.runs)} runs</Link> · {t.models} models · {t.datasets} datasets
              {t.running > 0 && <span className="ml-2 rounded bg-sky-100 px-1.5 py-0.5 text-xs text-sky-800 dark:bg-sky-950 dark:text-sky-300">{t.running} in progress</span>}
            </>
          ) : (
            "Speech-to-text and form-fill results across every run."
          )
        }
        actions={
          <Link href="/runs/new">
            <Button>New evaluation run</Button>
          </Link>
        }
      />
      <ErrorNote error={error} />

      {/* ── transcriptions per language ── */}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="All samples" value={t?.samples} sub={t && `${fmt.dur(t.sampleSec)} audio · ${n(t.transcriptions)} transcriptions · ${n(t.formFills)} form fills${t.goldenFills ? ` · ${n(t.goldenFills)} golden fills` : ""}${t.failed ? ` · ${t.failed} failed` : ""}`} active={lang === "all"} onClick={() => setLang("all")} />
        {langs.map((l) => (
          <Tile
            key={l.code}
            label={`${l.label} samples`}
            value={l.samples}
            sub={`${fmt.dur(l.sampleSec)} audio · ${n(l.transcriptions)} transcriptions${l.failed ? ` · ${l.failed} failed` : ""}`}
            active={lang === l.code}
            onClick={() => setLang(l.code)}
          />
        ))}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-zinc-500">Showing</span>
        {[{ code: "all", label: "All languages" }, ...langs].map((l) => (
          <button
            key={l.code}
            onClick={() => setLang(l.code)}
            className={cx(
              "rounded-md border px-2.5 py-1",
              lang === l.code ? "border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300" : "border-zinc-200 text-zinc-600 hover:border-zinc-400 dark:border-zinc-800 dark:text-zinc-400"
            )}
          >
            {l.label}
          </button>
        ))}
      </div>

      {/* ── leaderboards ── */}
      <div className="mb-6 grid gap-4 lg:grid-cols-3">
        {METRICS.map((m) => (
          <Leaderboard key={m.key} title={m.title} hint={m.hint} rows={board} metric={m.key} />
        ))}
      </div>

      {/* ── cost per audio minute ── */}
      {/* {data?.sttPerMin != null && (
        <div className="mb-6">
          <CostCard rows={data.cost?.[lang] ?? []} sttPerMin={data.sttPerMin} langName={langName} />
        </div>
      )} */}

      {/* ── form fill per form ── */}
      {!data ? null : !fills.length ? (
        <Card title="Form fill">
          <p className="text-sm text-zinc-500">No form fills for {langName} yet. Run form fill on a run whose dataset comes from scenarios.</p>
        </Card>
      ) : (
        <div className="space-y-4">
          {fills.map((f) => (
            <FormFillCard key={f.form} form={f.form} fillModels={f.fillModels} rows={f.rows} langName={langName} />
          ))}
        </div>
      )}

      {/* ── golden-transcript form fill per form: the fill model alone, no ASR errors ── */}
      {data && (
        <>
          <h2 className="mb-3 mt-8 text-sm font-semibold text-zinc-700 dark:text-zinc-300">
            Golden-transcript form fill
            <span className="ml-2 font-normal text-zinc-500">forms filled from the ground-truth transcript, not an ASR transcript</span>
          </h2>
          {!golden.length ? (
            <Card title="Golden-transcript form fill">
              <p className="text-sm text-zinc-500">
                No golden fills for {langName} yet. Run one on the <Link className="text-indigo-600 hover:underline dark:text-indigo-400" href="/golden-fill">Golden Fill</Link> page.
              </p>
            </Card>
          ) : (
            <div className="space-y-4">
              {golden.map((f) => (
                <GoldenFillCard key={f.form} form={f.form} rows={f.rows} asr={fills.find((x) => x.form === f.form)?.rows ?? []} langName={langName} />
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}

function Tile({ label, value, sub, active, onClick }: { label: string; value?: number; sub?: string | null; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={cx(
        "rounded-lg border bg-white p-4 text-left dark:bg-zinc-900",
        active ? "border-indigo-500 ring-1 ring-indigo-500" : "border-zinc-200 hover:border-indigo-400 dark:border-zinc-800"
      )}
    >
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value == null ? "—" : n(value)}</div>
      {sub && <div className="mt-1 text-xs text-zinc-500">{sub}</div>}
    </button>
  );
}

function Leaderboard({ title, hint, rows, metric }: { title: string; hint: string; rows: Board[]; metric: "wer" | "cer" | "cter" }) {
  const ranked = rows.filter((r) => r[metric] != null).sort((a, b) => a[metric]! - b[metric]!);
  const max = Math.max(...ranked.map((r) => r[metric]!), 0.0001);
  return (
    <Card title={<span title={hint}>{title}</span>}>
      {!ranked.length ? (
        <p className="text-sm text-zinc-500">{metric === "cter" ? "No transcripts with annotated clinical terms yet." : "No scored transcripts yet."}</p>
      ) : (
        <ol className="space-y-2.5">
          {ranked.map((r, i) => (
            <li key={r.modelId} className="text-sm">
              <div className="flex items-baseline justify-between gap-2">
                <span className={cx("truncate", i === 0 && "font-semibold")}>
                  <span className="mr-2 inline-block w-4 text-right tabular-nums text-zinc-400">{i + 1}</span>
                  {r.name}
                </span>
                <span className={cx("tabular-nums", i === 0 ? "font-semibold text-emerald-600 dark:text-emerald-400" : "text-zinc-700 dark:text-zinc-300")}>{fmt.pct(r[metric])}</span>
              </div>
              <div className="ml-6 mt-1 h-1.5 overflow-hidden rounded bg-zinc-100 dark:bg-zinc-800">
                <div className={cx("h-full rounded", i === 0 ? "bg-emerald-500" : "bg-zinc-400 dark:bg-zinc-500")} style={{ width: `${(r[metric]! / max) * 100}%` }} />
              </div>
              <div className="ml-6 mt-0.5 text-xs text-zinc-500">
                {n(r.transcriptions)} transcripts · {fmt.dur(r.audioSec)}
                {metric === "cter" && ` · ${n(r.termCount)} terms`}
              </div>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-3 text-xs text-zinc-400">Lower is better.</p>
    </Card>
  );
}

/** Accuracy over all of a fill model's fields, whatever the ASR model (field-weighted). */
const overall = (rows: FillRow[]) => {
  const fields = rows.reduce((a, r) => a + (r.accuracy != null ? r.fields : 0), 0);
  return fields ? rows.reduce((a, r) => a + (r.accuracy ?? 0) * (r.accuracy != null ? r.fields : 0), 0) / fields : null;
};

function FormFillCard({ form, fillModels, rows, langName }: { form: string; fillModels?: string[]; rows: FillRow[]; langName: string }) {
  // Older snapshots have no fill model per row: one unnamed group.
  const names = fillModels?.length ? fillModels : [...new Set(rows.map((r) => r.fillModel ?? ""))];
  const groups = names.map((fm) => {
    const list = rows.filter((r) => (r.fillModel ?? "") === fm).sort((a, b) => (b.accuracy ?? -1) - (a.accuracy ?? -1));
    return { fm, rows: list, overall: overall(list), transcripts: list.reduce((a, r) => a + r.transcripts, 0) };
  });
  const compare = groups.length > 1;
  const best = compare ? Math.max(...groups.map((g) => g.overall ?? -1)) : null;
  return (
    <Card
      title={`Form fill: ${form}`}
      actions={<span className="text-xs text-zinc-500">{compare ? `${groups.length} fill models · ` : groups[0]?.fm ? `filled by ${groups[0].fm} · ` : ""}{langName}</span>}
    >
      <div className="-mx-4 overflow-x-auto px-4">
        <table className="w-full whitespace-nowrap text-sm">
          <thead>
            <tr>
              <th className={thCls}>#</th>
              <th className={thCls}>ASR model</th>
              <th className={`${thCls} text-right`} title="Transcripts whose form was filled and graded">Transcripts</th>
              <th className={`${thCls} text-right`} title="Mean field score over all fields (1 correct or correctly empty, 0.5 partial)">Accuracy ↑</th>
              <th className={`${thCls} text-right`} title="Form fields graded across all transcripts (fields per form × transcripts), not counting fields with an empty ground truth that the fill gave a value (not scored). ✓ + ½ + ✗ + omission + correctly left empty add up to this.">Total fields</th>
              <th className={`${thCls} text-right`} title="correct / partial / incorrect">✓ / ½ / ✗</th>
              <th className={`${thCls} text-right`} title="Expected a value but the field stayed empty">Omission</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-zinc-800">
            {groups.map((g) => (
              <Fragment key={g.fm}>
                {compare && (
                  <tr className="border-t-2 border-zinc-300 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900/60">
                    <td colSpan={3} className={cx(tdCls, "text-xs")}>
                      <span className="text-zinc-500">Fill model </span>
                      <span className="font-mono font-semibold">{g.fm || "(unknown)"}</span>
                      <span className="ml-2 text-zinc-400">{n(g.transcripts)} fills</span>
                    </td>
                    <td
                      className={cx(tdCls, "text-right text-xs font-semibold", g.overall != null && g.overall === best && "text-emerald-600 dark:text-emerald-400")}
                      title="This fill model's accuracy over all its fields, every ASR model together"
                    >
                      {fmt.pct(g.overall)} overall
                    </td>
                    <td colSpan={3} />
                  </tr>
                )}
            {g.rows.map((r, i) => (
              <tr key={`${g.fm}:${r.modelId}`}>
                <td className={`${tdCls} text-zinc-400`}>{i + 1}</td>
                <td className={cx(tdCls, "font-medium")}>{r.name}</td>
                <td className={`${tdCls} text-right`}>{n(r.transcripts)}</td>
                <td className={cx(tdCls, "text-right font-semibold", i === 0 && "text-emerald-600 dark:text-emerald-400")}>{fmt.pct(r.accuracy)}</td>
                <td
                  className={`${tdCls} text-right`}
                  title={`${n(r.transcripts)} transcripts × ${r.transcripts ? n(Math.round(r.fields / r.transcripts)) : 0} fields\n= ${n(r.correct)} ✓ + ${n(r.partial)} ½ + ${n(r.incorrect)} ✗ + ${n(r.missed)} omission + ${n(r.correctEmpty)} correctly empty${r.hallucinated ? `\n(${n(r.hallucinated)} filled with an empty ground truth: not scored)` : ""}`}
                >
                  {n(r.fields)}
                </td>
                <td className={`${tdCls} text-right`}>
                  {n(r.correct)} / {n(r.partial)} / <span className={cx(r.incorrect > 0 && "text-red-600")}>{n(r.incorrect)}</span>
                </td>
                <td className={`${tdCls} text-right`}>{n(r.missed)}</td>
              </tr>
            ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/**
 * Golden fills of one form: one row per fill model. Next to it, the same fill model's accuracy on ASR transcripts
 * (best ASR model, and all ASR models together) and the gap: how much the ASR errors cost the form fill.
 */
function GoldenFillCard({ form, rows, asr, langName }: { form: string; rows: GoldenRow[]; asr: FillRow[]; langName: string }) {
  const ranked = [...rows].sort((a, b) => (b.accuracy ?? -1) - (a.accuracy ?? -1));
  const baseline = rows.reduce((a, r) => a + r.baseline, 0);
  return (
    <Card title={`Golden fill: ${form}`} actions={<span className="text-xs text-zinc-500">{rows.length} fill model{rows.length === 1 ? "" : "s"} · {langName}</span>}>
      <div className="-mx-4 overflow-x-auto px-4">
        <table className="w-full whitespace-nowrap text-sm">
          <thead>
            <tr>
              <th className={thCls}>#</th>
              <th className={thCls}>Fill model</th>
              <th className={`${thCls} text-right`} title="Scenarios whose form was filled from the golden transcript and graded">Scenarios</th>
              <th className={`${thCls} text-right`} title="Mean field score over scored fields, filled from the golden transcript (1 correct or correctly empty, 0.5 partial)">Golden accuracy ↑</th>
              <th className={`${thCls} text-right`} title="The same fill model on ASR transcripts: the best ASR model's accuracy (from runs; the scenarios may not be exactly the same set)">Best ASR fill</th>
              <th className={`${thCls} text-right`} title="The same fill model on ASR transcripts, every ASR model together">All ASR fills</th>
              <th className={`${thCls} text-right`} title="Golden accuracy − all-ASR accuracy: what the transcription errors cost the form fill">ASR gap</th>
              <th className={`${thCls} text-right`} title="Form fields graded across all scenarios, not counting fields with an empty ground truth that the fill gave a value (not scored)">Total fields</th>
              <th className={`${thCls} text-right`} title="correct / partial / incorrect">✓ / ½ / ✗</th>
              <th className={`${thCls} text-right`} title="Expected a value but the field stayed empty">Omission</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-zinc-800">
            {ranked.map((r, i) => {
              const mine = asr.filter((a) => a.fillModel === r.fillModel);
              const best = mine.reduce<FillRow | null>((b, a) => (a.accuracy != null && (b?.accuracy == null || a.accuracy > b.accuracy) ? a : b), null);
              const all = overall(mine);
              const gap = r.accuracy != null && all != null ? r.accuracy - all : null;
              return (
                <tr key={r.fillModel}>
                  <td className={`${tdCls} text-zinc-400`}>{i + 1}</td>
                  <td className={cx(tdCls, "font-mono font-medium")}>{r.fillModel}</td>
                  <td className={`${tdCls} text-right`}>{n(r.transcripts)}</td>
                  <td className={cx(tdCls, "text-right font-semibold", i === 0 && "text-emerald-600 dark:text-emerald-400")}>{fmt.pct(r.accuracy)}</td>
                  <td className={`${tdCls} text-right`} title={best ? best.name : undefined}>
                    {best ? <>{fmt.pct(best.accuracy)} <span className="text-xs text-zinc-400">{best.name}</span></> : <span className="text-zinc-400">—</span>}
                  </td>
                  <td className={`${tdCls} text-right`}>{all != null ? fmt.pct(all) : <span className="text-zinc-400">—</span>}</td>
                  <td className={cx(tdCls, "text-right", gap != null && gap > 0 && "text-red-600")}>
                    {gap == null ? <span className="text-zinc-400">—</span> : `${gap > 0 ? "−" : "+"}${(Math.abs(gap) * 100).toFixed(2)} pts`}
                  </td>
                  <td
                    className={`${tdCls} text-right`}
                    title={`${n(r.correct)} ✓ + ${n(r.partial)} ½ + ${n(r.incorrect)} ✗ + ${n(r.missed)} omission + ${n(r.correctEmpty)} correctly empty${r.hallucinated ? `\n(${n(r.hallucinated)} filled with an empty ground truth: not scored)` : ""}`}
                  >
                    {n(r.fields)}
                  </td>
                  <td className={`${tdCls} text-right`}>
                    {n(r.correct)} / {n(r.partial)} / <span className={cx(r.incorrect > 0 && "text-red-600")}>{n(r.incorrect)}</span>
                  </td>
                  <td className={`${tdCls} text-right`}>{n(r.missed)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {baseline > 0 && (
        <p className="mt-3 text-xs text-sky-700 dark:text-sky-400">
          {n(baseline)} golden fill(s) are of scenarios without ground truth: graded against the grader model&apos;s fill of the same transcript, so they only show agreement with it.
        </p>
      )}
      <p className="mt-3 text-xs text-zinc-400">ASR gap: how many accuracy points the form fill loses on ASR transcripts compared with the golden transcript.</p>
    </Card>
  );
}

// const usd = (v: number | null | undefined, d = 4) => (v == null ? "—" : `$${v.toFixed(d)}`);

/** Estimated cost of one audio minute through the pipeline: ElevenLabs transcription + each fill model. */
// function CostCard({ rows, sttPerMin, langName }: { rows: CostRow[]; sttPerMin: number; langName: string }) {
//   const cheapest = Math.min(...rows.map((r) => r.totalPerMin ?? Infinity));
//   return (
//     <Card title="Cost per audio minute: ElevenLabs + form fill" actions={<span className="text-xs text-zinc-500">{langName}</span>}>
//       {!rows.length ? (
//         <p className="text-sm text-zinc-500">No form fills for {langName} yet.</p>
//       ) : (
//         <div className="-mx-4 overflow-x-auto px-4">
//           <table className="w-full whitespace-nowrap text-sm">
//             <thead>
//               <tr>
//                 <th className={thCls}>Fill model</th>
//                 <th className={`${thCls} text-right`} title="Audio minutes of every transcript this model filled (one per ASR model × sample)">Audio min</th>
//                 <th className={`${thCls} text-right`} title="ElevenLabs Scribe batch transcription (ELEVENLABS_STT_USD_PER_HOUR ÷ 60)">ElevenLabs / min</th>
//                 <th className={`${thCls} text-right`} title="Fill model cost ÷ audio minutes, from the tokens the fills actually used (fill call only, not grading)">Fill / min</th>
//                 <th className={`${thCls} text-right`} title="ElevenLabs + fill model">Total / min ↓</th>
//                 <th className={`${thCls} text-right`}>Total / hour</th>
//                 <th className={`${thCls} text-right`} title="Fill model cost of one transcript">Fill / transcript</th>
//                 <th className={`${thCls} text-right`} title="Total / min × audio minutes: what these fills cost end to end (ElevenLabs + fill model)">Total cost</th>
//                 <th className={`${thCls} text-right`} title="Tokens per audio minute: input (of which cached) · output incl. reasoning">Tokens / min in · out</th>
//                 <th className={`${thCls} text-right`} title="USD per 1M tokens: input / cached input / output (LLM_PRICES)">Price / 1M</th>
//                 <th className={`${thCls} text-right`} title="Fills with token usage ÷ all fills. est. = backfilled for fills made before usage was recorded: tokens counted from the prompt and the saved fill, scaled by real calibration calls (covers reasoning tokens).">Basis</th>
//               </tr>
//             </thead>
//             <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-zinc-800">
//               {rows.map((r) => (
//                 <tr key={r.fillModel}>
//                   <td className={cx(tdCls, "font-mono font-medium")}>{r.fillModel}</td>
//                   <td className={`${tdCls} text-right`}>{r.allAudioSec != null ? n(Math.round(r.allAudioSec / 60)) : "—"}</td>
//                   <td className={`${tdCls} text-right`}>{usd(r.sttPerMin)}</td>
//                   <td className={`${tdCls} text-right`}>{usd(r.llmPerMin)}</td>
//                   <td className={cx(tdCls, "text-right font-semibold", r.totalPerMin != null && r.totalPerMin === cheapest && "text-emerald-600 dark:text-emerald-400")}>{usd(r.totalPerMin)}</td>
//                   <td className={`${tdCls} text-right`}>{usd(r.totalPerMin != null ? r.totalPerMin * 60 : null, 2)}</td>
//                   <td className={`${tdCls} text-right`}>{usd(r.llmPerFill)}</td>
//                   <td className={`${tdCls} text-right`}>{usd(r.totalCost, 2)}</td>
//                   <td className={`${tdCls} text-right`}>
//                     {r.tokensPerMin ? (
//                       <>
//                         {n(Math.round(r.tokensPerMin.input))}
//                         {r.tokensPerMin.cachedInput > 0 && <span className="text-zinc-400"> ({n(Math.round(r.tokensPerMin.cachedInput))})</span>} · {n(Math.round(r.tokensPerMin.output))}
//                       </>
//                     ) : (
//                       "—"
//                     )}
//                   </td>
//                   <td className={cx(tdCls, "text-right text-xs", !r.price && "text-amber-600")}>
//                     {r.price ? `$${r.price.input} / $${r.price.cachedInput} / $${r.price.output}` : "no price: set LLM_PRICES"}
//                   </td>
//                   <td className={cx(tdCls, "text-right text-xs", r.measured < r.fills && "text-zinc-500")}>
//                     {n(r.measured)} / {n(r.fills)}
//                     {!!r.estimated && <span className="text-amber-600"> · {r.estimated === r.measured ? "all" : n(r.estimated)} est.</span>}
//                   </td>
//                 </tr>
//               ))}
//             </tbody>
//           </table>
//         </div>
//       )}
//       <p className="mt-3 text-xs text-zinc-400">
//         ElevenLabs Scribe at {usd(sttPerMin * 60, 2)}/hour + the fill model&apos;s list price × the tokens it actually used per audio minute. Grading is
//         excluded (eval only). Older fills (est.) are estimated: their tokens are counted from the prompt and the saved fill, then scaled by real
//         calibration fills.
//       </p>
//     </Card>
//   );
// }
