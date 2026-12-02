"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Badge, Button, Card, ErrorNote, Input, PageHeader, Select, api, cx, fmt, jsonInit, tdCls, thCls, useApi } from "@/components/ui";
import { labelTone } from "@/components/Findings";
import { labelName } from "@/lib/findings";
import { align, type MissedTerm } from "@/lib/wer";

type Summary = { modelId: string; modelName: string; samples: number; errorCount: number; wer: number | null; cer: number | null; cter?: number | null; termCount?: number; cterByLabel?: { label: string; count: number; errors: number; cter: number }[]; rtfx: number | null; avgLatencyMs: number | null; totalAudioSec: number; scoredSamples?: number };
type Result = {
  _id: string;
  modelId: string;
  sampleId: string;
  hypothesis: string;
  normReference: string;
  normHypothesis: string;
  wer?: number;
  cer?: number;
  termCount?: number;
  termErrors?: number;
  missedTerms?: MissedTerm[];
  latencyMs?: number;
  timings?: Record<string, number> | null;
  error: string;
};
function timingsTitle(t?: Record<string, number> | null) {
  if (!t) return undefined;
  return Object.entries(t)
    .map(([k, v]) => (k.endsWith("Ms") ? `${k.slice(0, -2)}: ${(v / 1000).toFixed(2)}s` : `${k}: ${v}`))
    .join("\n");
}

type Data = {
  run: {
    _id: string;
    name: string;
    status: string;
    done: number;
    total: number;
    failed: number;
    concurrency: number;
    scorer: string;
    error: string;
    startedAt?: string;
    finishedAt?: string;
    datasetId: { _id: string; name: string };
    summary: Summary[];
  };
  active: boolean;
  models: { _id: string; name: string; provider: string; modelId: string }[];
  samples: { _id: string; name: string; reference: string; durationSec: number }[];
  results: Result[];
};

const PAGE = 25;

function Diff({ r }: { r: Result }) {
  const ops = useMemo(() => {
    const ref = r.normReference ? r.normReference.split(" ") : [];
    const hyp = r.normHypothesis ? r.normHypothesis.split(" ") : [];
    return align(ref, hyp);
  }, [r.normReference, r.normHypothesis]);
  return (
    <span className="leading-relaxed">
      {ops.map((o, i) =>
        o.op === "eq" ? (
          <span key={i}>{o.hyp} </span>
        ) : o.op === "sub" ? (
          <span key={i} title={`ref: ${o.ref}`} className="rounded bg-amber-100 px-0.5 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">{o.hyp} </span>
        ) : o.op === "ins" ? (
          <span key={i} title="insertion" className="rounded bg-sky-100 px-0.5 text-sky-900 dark:bg-sky-900/50 dark:text-sky-200">{o.hyp} </span>
        ) : (
          <span key={i} title="deletion" className="rounded bg-red-100 px-0.5 text-red-800 line-through dark:bg-red-900/50 dark:text-red-200">{o.ref} </span>
        )
      )}
    </span>
  );
}

export default function RunDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [poll, setPoll] = useState(true);
  const { data, error, reload } = useApi<Data>(`/api/runs/${id}`, poll ? 3000 : undefined);
  const [view, setView] = useState<"diff" | "raw">("diff");
  const [filter, setFilter] = useState<"all" | "errors" | "worst">("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);

  // Stop polling once the run is no longer executing.
  if (data && !data.active && poll) setPoll(false);
  if (data && data.active && !poll) setPoll(true);

  const byKey = useMemo(() => {
    const m = new Map<string, Result>();
    for (const r of data?.results ?? []) m.set(`${r.modelId}:${r.sampleId}`, r);
    return m;
  }, [data?.results]);

  const leaderboard = useMemo(
    () => [...(data?.run.summary ?? [])].sort((a, b) => (a.wer ?? Infinity) - (b.wer ?? Infinity)),
    [data?.run.summary]
  );

  // Finding labels present in this run (clinical_findings, drugs, advices…) → one CTER column each.
  const cterLabels = useMemo(
    () => [...new Set((data?.run.summary ?? []).flatMap((s) => (s.cterByLabel ?? []).map((l) => l.label)))].sort(),
    [data?.run.summary]
  );
  // Term occurrences come from the references, so they're the same for every model: show them once, in the header.
  const summaries = data?.run.summary ?? [];
  const termTotal = Math.max(0, ...summaries.map((s) => s.termCount ?? 0));
  const hasCter = termTotal > 0;
  const perLabel =
    hasCter && cterLabels.length > 1
      ? cterLabels.map((label) => ({ label, count: Math.max(0, ...summaries.map((s) => s.cterByLabel?.find((c) => c.label === label)?.count ?? 0)) }))
      : [];

  const rows = useMemo(() => {
    if (!data) return [];
    let s = data.samples;
    if (q.trim()) {
      const t = q.toLowerCase();
      s = s.filter((x) => x.name.toLowerCase().includes(t) || x.reference.toLowerCase().includes(t));
    }
    const sampleResults = (sid: string) => data.models.map((m) => byKey.get(`${m._id}:${sid}`));
    if (filter === "errors") s = s.filter((x) => sampleResults(x._id).some((r) => r?.error));
    if (filter === "worst") {
      const avg = (sid: string) => {
        const w = sampleResults(sid).map((r) => r?.wer).filter((v): v is number => v != null);
        return w.length ? w.reduce((a, b) => a + b, 0) / w.length : -1;
      };
      s = [...s].sort((a, b) => avg(b._id) - avg(a._id));
    }
    return s;
  }, [data, q, filter, byKey]);

  const [actionError, setActionError] = useState<string | null>(null);
  const [rescoring, setRescoring] = useState(false);
  async function action(a: "cancel" | "resume" | "rescore") {
    setActionError(null);
    if (a === "rescore") setRescoring(true);
    try {
      await api(`/api/runs/${id}`, jsonInit("POST", { action: a }));
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setRescoring(false);
    }
    setPoll(true);
    reload();
  }
  async function remove() {
    if (!confirm("Delete this run and all its results?")) return;
    await api(`/api/runs/${id}`, { method: "DELETE" });
    router.push("/runs");
  }

  if (error && !data) return <ErrorNote error={error} />;
  if (!data) return <p className="text-sm text-zinc-500">Loading…</p>;
  const { run } = data;
  const pct = run.total ? (run.done / run.total) * 100 : 0;
  const canResume = !data.active && (run.status !== "completed" || run.failed > 0);
  const pageRows = rows.slice(page * PAGE, (page + 1) * PAGE);
  const pages = Math.ceil(rows.length / PAGE);

  return (
    <>
      <PageHeader
        title={run.name}
        sub={
          <>
            Dataset <Link className="text-indigo-600 hover:underline" href={`/datasets/${run.datasetId._id}`}>{run.datasetId.name}</Link> · scorer {run.scorer} · concurrency {run.concurrency} · started {fmt.date(run.startedAt)}
            {run.finishedAt && <> · finished {fmt.date(run.finishedAt)}</>}
          </>
        }
        actions={
          <>
            {data.active && <Button variant="secondary" onClick={() => action("cancel")}>Cancel</Button>}
            {canResume && <Button variant="secondary" onClick={() => action("resume")}>{run.failed > 0 ? "Retry failed / resume" : "Resume"}</Button>}
            {!data.active && run.done > 0 && (
              <Button variant="secondary" disabled={rescoring} onClick={() => action("rescore")} title="Recompute WER/CER/CTER with the current clinical term list">
                {rescoring ? "Rescoring…" : "Rescore"}
              </Button>
            )}
            <a href={`/api/runs/${id}/export?format=csv`}><Button variant="secondary">Export CSV</Button></a>
            <a href={`/api/runs/${id}/export?format=jsonl`}><Button variant="secondary">JSONL</Button></a>
            <Button variant="danger" onClick={remove}>Delete</Button>
          </>
        }
      />

      <div className="mb-6 flex items-center gap-3 text-sm">
        <Badge>{data.active && run.status !== "running" ? "running" : run.status}</Badge>
        <div className="h-2 flex-1 overflow-hidden rounded bg-zinc-200 dark:bg-zinc-800">
          <div className={cx("h-full transition-all", run.failed ? "bg-amber-500" : "bg-indigo-600")} style={{ width: `${pct}%` }} />
        </div>
        <span className="tabular-nums text-zinc-500">
          {run.done}/{run.total}
          {run.failed > 0 && <span className="text-red-600"> · {run.failed} failed</span>}
        </span>
      </div>
      {run.status === "running" && !data.active && (
        <p className="mb-4 text-sm text-amber-600">This run isn’t executing (the server probably restarted). Click Resume to continue where it stopped.</p>
      )}
      <ErrorNote error={actionError || run.error} />
      {!run.error && run.failed > 0 && !data.active && (
        <div className="mb-4">
          <ErrorNote error={`${run.failed} of ${run.done} transcriptions failed. First error: ${data.results.find((r) => r.error)?.error ?? "see below"}`} />
        </div>
      )}
      {data.samples.some((s) => !s.reference.trim()) && (
        <p className="my-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          {data.samples.filter((s) => !s.reference.trim()).length} sample(s) have no reference transcript, so WER/CER can&apos;t be measured for them.{" "}
          <Link className="underline" href={`/datasets/${run.datasetId._id}`}>Add references on the dataset page</Link>, then start a new run.
        </p>
      )}

      <Card title="Leaderboard" className="mb-6">
        <div className="-mx-4 overflow-x-auto px-4">
        <table className="w-full whitespace-nowrap text-sm [&_td]:px-2 [&_th]:px-2">
          <thead>
            <tr>
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom")}>#</th>
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom")}>Model</th>
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")}>WER ↓</th>
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")}>CER ↓</th>
              {!hasCter && (
                <th className={cx(thCls, "text-right")} title="Clinical term error rate. Upload clinical findings on the dataset page, then Rescore.">CTER ↓</th>
              )}
              {hasCter && (
                <th
                  colSpan={1 + perLabel.length}
                  className={cx(thCls, "border-b border-l border-zinc-200 text-center dark:border-zinc-800")}
                  title="Clinical term error rate: clinical term occurrences in the references that weren't transcribed exactly ÷ all clinical term occurrences. Number under each heading = occurrences in the references."
                >
                  CTER ↓
                </th>
              )}
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right", hasCter && "border-l border-zinc-200 dark:border-zinc-800")} title="Inverse real-time factor: seconds of audio per second of processing">RTFx ↑</th>
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")}>Latency</th>
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")} title="Samples with a reference (scored for WER/CER) / total samples">Scored</th>
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")}>Errors</th>
            </tr>
            {hasCter && (
              <tr>
                <th className={cx(thCls, "border-l border-zinc-200 text-right dark:border-zinc-800")} title={`${termTotal} clinical term occurrence(s) in references`}>
                  all<span className="block font-normal text-zinc-400">{termTotal}</span>
                </th>
                {perLabel.map(({ label, count }) => (
                  <th key={label} className={cx(thCls, "text-right")} title={`CTER for ${labelName(label)} only · ${count} occurrence(s) in references`}>
                    {labelName(label)}<span className="block font-normal text-zinc-400">{count}</span>
                  </th>
                ))}
              </tr>
            )}
          </thead>
          <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-zinc-800">
            {leaderboard.map((s, i) => (
              <tr key={s.modelId}>
                <td className={`${tdCls} text-zinc-400`}>{i + 1}</td>
                <td className={`${tdCls} font-medium`}>{s.modelName}</td>
                <td className={`${tdCls} text-right font-semibold`}>{s.wer == null && s.samples > s.errorCount ? <span className="font-normal text-zinc-400" title="No reference transcripts, so accuracy can't be measured">no refs</span> : fmt.pct(s.wer)}</td>
                <td className={`${tdCls} text-right`}>{fmt.pct(s.cer)}</td>
                {!hasCter && <td className={`${tdCls} text-right text-zinc-400`}>—</td>}
                {hasCter && (
                  <td className={cx(tdCls, "border-l border-zinc-200 text-right font-semibold dark:border-zinc-800")} title={s.termCount ? `${s.termCount} clinical term occurrence(s) in references` : "No clinical terms found in references"}>
                    {fmt.pct(s.cter)}
                  </td>
                )}
                {perLabel.map(({ label }) => {
                  const x = s.cterByLabel?.find((c) => c.label === label);
                  return (
                    <td key={label} className={`${tdCls} text-right`} title={x ? `${x.errors} of ${x.count} missed` : undefined}>
                      {x ? fmt.pct(x.cter) : "—"}
                    </td>
                  );
                })}
                <td className={cx(tdCls, "text-right", hasCter && "border-l border-zinc-200 dark:border-zinc-800")}>{fmt.num(s.rtfx, 1)}</td>
                <td className={`${tdCls} text-right`}>{s.avgLatencyMs == null ? "—" : `${Math.round(s.avgLatencyMs)} ms`}</td>
                <td className={`${tdCls} text-right`}>{s.scoredSamples ?? s.samples} / {s.samples}</td>
                <td className={cx(tdCls, "text-right", s.errorCount > 0 && "text-red-600")}>{s.errorCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        <p className="mt-3 text-xs text-zinc-500">
          WER/CER are corpus-level (total edits ÷ total reference words/chars), as on the Open ASR Leaderboard. CTER = clinical terms not transcribed exactly ÷ clinical term occurrences in the references (from each sample&apos;s uploaded clinical findings; number under each CTER heading = occurrences in the references; see every wrong term in <Link className="underline" href="/clinical-terms">Clinical Terms</Link>). RTFx = total audio duration ÷ total request time (includes network for API models).
        </p>
      </Card>

      <Card
        title={`Per-sample comparison (${rows.length})`}
        actions={
          <>
            <Input placeholder="Search…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} className="w-48" />
            <Select value={filter} onChange={(e) => { setFilter(e.target.value as typeof filter); setPage(0); }} className="w-40">
              <option value="all">All samples</option>
              <option value="worst">Worst WER first</option>
              <option value="errors">Has errors</option>
            </Select>
            <Select value={view} onChange={(e) => setView(e.target.value as typeof view)} className="w-36">
              <option value="diff">Diff view</option>
              <option value="raw">Raw output</option>
            </Select>
          </>
        }
      >
        {view === "diff" && (
          <p className="mb-3 text-xs text-zinc-500">
            Normalized text. <span className="rounded bg-amber-100 px-1 dark:bg-amber-900/50">substitution</span>{" "}
            <span className="rounded bg-sky-100 px-1 dark:bg-sky-900/50">insertion</span>{" "}
            <span className="rounded bg-red-100 px-1 line-through dark:bg-red-900/50">deletion</span> — hover for the reference word.
          </p>
        )}
        <div className="space-y-4">
          {pageRows.map((s) => (
            <div key={s._id} className="rounded-md border border-zinc-200 dark:border-zinc-800">
              <div className="flex flex-wrap items-center gap-3 border-b border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950">
                <span className="font-mono text-xs">{s.name}</span>
                <span className="text-xs text-zinc-500">{fmt.dur(s.durationSec)}</span>
                <audio controls preload="none" src={`/api/samples/${s._id}/audio`} className="ml-auto h-8 w-64" />
              </div>
              <div className="px-3 py-2 text-sm">
                <div className="mb-2 text-zinc-600 dark:text-zinc-400"><span className="mr-2 text-xs font-semibold uppercase text-zinc-400">Reference</span>{s.reference || <i>(none)</i>}</div>
                <table className="w-full">
                  <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                    {data.models.map((m) => {
                      const r = byKey.get(`${m._id}:${s._id}`);
                      return (
                        <tr key={m._id}>
                          <td className="w-48 py-1.5 pr-3 align-top text-xs font-medium">{m.name}</td>
                          <td className="w-20 py-1.5 pr-3 align-top text-xs tabular-nums" title="WER">
                            {r && !r.error && !s.reference.trim() ? <span className="text-zinc-400">no ref</span> : r && !r.error ? <span className={cx((r.wer ?? 0) > 0.2 ? "text-red-600" : (r.wer ?? 0) > 0 ? "text-amber-600" : "text-emerald-600")}>{fmt.pct(r.wer)}</span> : ""}
                          </td>
                          <td className="py-1.5 align-top">
                            {!r ? (
                              <span className="text-xs text-zinc-400">pending…</span>
                            ) : r.error ? (
                              <span className="text-xs text-red-600">{r.error}</span>
                            ) : (
                              <>
                                {view === "diff" ? <Diff r={r} /> : r.hypothesis}
                                {!!r.missedTerms?.length && (
                                  <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-red-600">
                                    Missed clinical terms:
                                    {r.missedTerms.map((t, i) =>
                                      typeof t === "string" ? (
                                        <span key={i}>{t}</span>
                                      ) : (
                                        <span key={i} title={labelName(t.label)} className={cx("rounded px-1.5 py-0.5", labelTone(t.label))}>
                                          {t.text}
                                          {t.heard != null && <> → {t.heard ? <b>{t.heard}</b> : <i>missing</i>}</>}
                                        </span>
                                      )
                                    )}
                                  </div>
                                )}
                              </>
                            )}
                          </td>
                          <td className="w-24 py-1.5 pr-3 align-top text-xs tabular-nums" title="Clinical term error rate (terms missed / terms in reference)">
                            {r && !r.error && r.termCount ? (
                              <span className={cx(r.termErrors ? "text-red-600" : "text-emerald-600")}>
                                CTER {fmt.pct((r.termErrors ?? 0) / r.termCount)}
                              </span>
                            ) : ""}
                          </td>
                          <td
                            className="w-20 py-1.5 pl-3 text-right align-top text-xs tabular-nums text-zinc-500"
                            title={timingsTitle(r?.timings)}
                          >
                            {r?.latencyMs != null ? `${(r.latencyMs / 1000).toFixed(2)}s` : ""}
                            {r?.timings?.transcribedMs != null && (
                              <div className="text-[10px] text-zinc-400" title="Server time until speech recognition finished (before note generation)">
                                asr {(r.timings.transcribedMs / 1000).toFixed(1)}s
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
        {pages > 1 && (
          <div className="mt-4 flex items-center justify-center gap-2 text-sm">
            <Button variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Prev</Button>
            <span className="tabular-nums text-zinc-500">{page + 1} / {pages}</span>
            <Button variant="secondary" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        )}
      </Card>
    </>
  );
}
