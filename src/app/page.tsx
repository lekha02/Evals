"use client";

import Link from "next/link";
import { useState } from "react";
import { Button, Card, ErrorNote, PageHeader, cx, fmt, tdCls, thCls, useApi } from "@/components/ui";

type LangStat = { code: string; label: string; samples: number; sampleSec: number; transcriptions: number; failed: number; audioSec: number; runs: number };
type Board = { modelId: string; name: string; transcriptions: number; audioSec: number; wer: number | null; cer: number | null; cter: number | null; termCount: number };
type FillRow = { name: string; modelId: string; transcripts: number; fields: number; accuracy: number | null; recall: number | null; correct: number; partial: number; incorrect: number; missed: number; hallucinated: number; correctEmpty: number };
type Stats = {
  totals: { runs: number; running: number; models: number; datasets: number; samples: number; sampleSec: number; transcriptions: number; failed: number; audioSec: number; formFills: number };
  languages: LangStat[];
  leaderboard: Record<string, Board[]>;
  formFill: { form: string; lang: string; rows: FillRow[] }[];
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
        <Tile label="All samples" value={t?.samples} sub={t && `${fmt.dur(t.sampleSec)} audio · ${n(t.transcriptions)} transcriptions · ${n(t.formFills)} form fills${t.failed ? ` · ${t.failed} failed` : ""}`} active={lang === "all"} onClick={() => setLang("all")} />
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

      {/* ── form fill per form ── */}
      {!data ? null : !fills.length ? (
        <Card title="Form fill">
          <p className="text-sm text-zinc-500">No form fills for {langName} yet. Run form fill on a run whose dataset comes from scenarios.</p>
        </Card>
      ) : (
        <div className="space-y-4">
          {fills.map((f) => (
            <FormFillCard key={f.form} form={f.form} rows={f.rows} langName={langName} />
          ))}
        </div>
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

function FormFillCard({ form, rows, langName }: { form: string; rows: FillRow[]; langName: string }) {
  const sorted = [...rows].sort((a, b) => (b.accuracy ?? -1) - (a.accuracy ?? -1));
  return (
    <Card title={`Form fill: ${form}`} actions={<span className="text-xs text-zinc-500">{langName}</span>}>
      <div className="-mx-4 overflow-x-auto px-4">
        <table className="w-full whitespace-nowrap text-sm">
          <thead>
            <tr>
              <th className={thCls}>#</th>
              <th className={thCls}>ASR model</th>
              <th className={`${thCls} text-right`} title="Transcripts whose form was filled and graded">Transcripts</th>
              <th className={`${thCls} text-right`} title="Mean field score over all fields (1 correct or correctly empty, 0.5 partial)">Accuracy ↑</th>
              <th className={`${thCls} text-right`} title="Form fields graded across all transcripts (fields per form × transcripts). ✓ + ½ + ✗ + missed + hallucinated + correctly left empty add up to this.">Total fields</th>
              <th className={`${thCls} text-right`} title="correct / partial / incorrect">✓ / ½ / ✗</th>
              <th className={`${thCls} text-right`} title="Expected a value but the field stayed empty">Missed</th>
              <th className={`${thCls} text-right`} title="Filled a field the conversation never mentions">Hallucinated</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-zinc-800">
            {sorted.map((r, i) => (
              <tr key={r.modelId}>
                <td className={`${tdCls} text-zinc-400`}>{i + 1}</td>
                <td className={cx(tdCls, "font-medium")}>{r.name}</td>
                <td className={`${tdCls} text-right`}>{n(r.transcripts)}</td>
                <td className={cx(tdCls, "text-right font-semibold", i === 0 && "text-emerald-600 dark:text-emerald-400")}>{fmt.pct(r.accuracy)}</td>
                <td
                  className={`${tdCls} text-right`}
                  title={`${n(r.transcripts)} transcripts × ${r.transcripts ? n(Math.round(r.fields / r.transcripts)) : 0} fields\n= ${n(r.correct)} ✓ + ${n(r.partial)} ½ + ${n(r.incorrect)} ✗ + ${n(r.missed)} missed + ${n(r.hallucinated)} hallucinated + ${n(r.correctEmpty)} correctly empty`}
                >
                  {n(r.fields)}
                </td>
                <td className={`${tdCls} text-right`}>
                  {n(r.correct)} / {n(r.partial)} / <span className={cx(r.incorrect > 0 && "text-red-600")}>{n(r.incorrect)}</span>
                </td>
                <td className={`${tdCls} text-right`}>{n(r.missed)}</td>
                <td className={cx(tdCls, "text-right", r.hallucinated > 0 && "text-fuchsia-600")}>{n(r.hallucinated)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
