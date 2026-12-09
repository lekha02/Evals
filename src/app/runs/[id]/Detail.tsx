"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, ErrorNote, Input, PageHeader, Pager, Select, api, cx, fmt, jsonInit, tdCls, thCls, useApi } from "@/components/ui";
import { FindingChips, labelTone } from "@/components/Findings";
import { FormFillGrid, FormFillPanel, type Fill } from "@/components/FormFillPanel";
import { labelName, type Finding } from "@/lib/findings";
import { align, type MissedTerm } from "@/lib/wer";

type Summary = { modelId: string; modelName: string; samples: number; errorCount: number; wer: number | null; cer: number | null; cter?: number | null; termCount?: number; cterByLabel?: { label: string; count: number; errors: number; cter: number }[]; rtfx: number | null; avgLatencyMs: number | null; totalAudioSec: number; scoredSamples?: number; judgedSamples?: number; judgeScore?: number | null; jwer?: number | null; meaningPreserved?: number | null; judgeMinor?: number; judgeMajor?: number; judgeCritical?: number };
type Severity = "not_an_error" | "minor" | "major" | "critical";
type Judge = {
  model: string;
  score: number;
  meaningPreserved: boolean;
  summary: string;
  errors: { ref: string; hyp: string; edits: number; severity: Severity; category: string; explanation: string }[];
  missedByWer: { text: string; severity: Severity; category: string; explanation: string }[];
  judgedEdits: number;
  minor: number;
  major: number;
  critical: number;
  notAnError: number;
};
const sevTone: Record<Severity, string> = {
  critical: "bg-red-600 text-white",
  major: "bg-orange-100 text-orange-900 dark:bg-orange-900/50 dark:text-orange-200",
  minor: "bg-yellow-100 text-yellow-900 dark:bg-yellow-900/40 dark:text-yellow-200",
  not_an_error: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400",
};
const catName = (c: string) => c.replace(/_/g, " ");

function JudgeBlock({ j }: { j: Judge }) {
  const [showAll, setShowAll] = useState(false);
  const real = j.errors.filter((e) => e.severity !== "not_an_error");
  const order: Severity[] = ["critical", "major", "minor", "not_an_error"];
  const list = (showAll ? j.errors : real).slice().sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  return (
    <div className="mt-1.5 rounded border border-violet-200 bg-violet-50/50 px-2 py-1.5 text-xs dark:border-violet-900 dark:bg-violet-950/30">
      <div className="text-zinc-600 dark:text-zinc-400">
        <span className="mr-1 font-semibold text-violet-700 dark:text-violet-300">Judge</span>
        {j.summary}
      </div>
      {(list.length > 0 || j.missedByWer.length > 0) && (
        <div className="mt-1 flex flex-wrap gap-1">
          {list.map((e, i) => (
            <span key={i} className={cx("rounded px-1.5 py-0.5", sevTone[e.severity])} title={`${e.severity} · ${catName(e.category)}\n${e.explanation}`}>
              {e.ref || "∅"} → <b>{e.hyp || "∅"}</b> <span className="opacity-70">· {catName(e.category)}</span>
            </span>
          ))}
          {j.missedByWer.map((m, i) => (
            <span key={`m${i}`} className={cx("rounded px-1.5 py-0.5 ring-1 ring-violet-400", sevTone[m.severity])} title={`Not counted by WER · ${m.severity} · ${catName(m.category)}\n${m.explanation}`}>
              {m.text} <span className="opacity-70">· not in WER</span>
            </span>
          ))}
        </div>
      )}
      {j.notAnError > 0 && (
        <button className="mt-1 text-violet-700 underline dark:text-violet-300" onClick={() => setShowAll(!showAll)}>
          {showAll ? "Hide" : "Show"} {j.notAnError} WER difference(s) the judge says are not errors
        </button>
      )}
    </div>
  );
}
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
  judge?: Judge;
  judgeError?: string;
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
    judgeStatus?: "idle" | "running" | "done" | "failed";
    judgeDone?: number;
    judgeTotal?: number;
    judgeFailed?: number;
    judgeError?: string;
    formFill?: boolean;
  };
  active: boolean;
  judging?: boolean;
  models: { _id: string; name: string; provider: string; modelId: string }[];
  sampleCount: number;
  missingRefs: number;
  judgeable: number;
  unjudged: number;
  firstError: string;
};

/** A collapsed sample row: per model, only the numbers. */
type Brief = { modelId: string; wer: number | null; error: string; termCount: number; termErrors: number; judgeScore: number | null; judgeCritical: number; judgeMajor: number; latencyMs: number | null; formFillAccuracy: number | null };
type SampleRow = { _id: string; name: string; durationSec: number; hasRef: boolean; results: Brief[] };
type SamplePage = { total: number; rows: SampleRow[] };
/** One opened sample: transcripts, clinical terms, judge and form fill. */
type SampleDetailData = {
  sample: { _id: string; name: string; reference: string; durationSec: number; findings: Finding[] };
  scenario: { _id: string; name: string; baseline: boolean } | null;
  results: { modelId: string; modelName: string; result: Result | null; formFill: Fill | null; formFillError: string; fills?: Fill[]; fillErrors?: { model: string; error: string }[] }[];
};

const PAGE = 10;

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
  const [filter, setFilter] = useState<"all" | "errors" | "worst" | "critical">("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);

  // Stop polling once the run is no longer executing.
  const busyRun = !!data && (data.active || !!data.judging);
  if (data && !busyRun && poll) setPoll(false);
  if (data && busyRun && !poll) setPoll(true);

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

  // Search: wait for typing to pause before asking the server.
  const [qDebounced, setQDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQDebounced(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const list = useApi<SamplePage>(
    `/api/runs/${id}/samples?page=${page}&limit=${PAGE}&filter=${filter}${qDebounced ? `&q=${encodeURIComponent(qDebounced)}` : ""}`,
    data?.active ? 5000 : undefined
  );
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (sid: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(sid)) n.delete(sid);
      else n.add(sid);
      return n;
    });

  const [actionError, setActionError] = useState<string | null>(null);
  const [rescoring, setRescoring] = useState(false);
  async function action(a: "cancel" | "resume" | "rescore" | "judge", extra: Record<string, unknown> = {}) {
    setActionError(null);
    if (a === "rescore") setRescoring(true);
    try {
      await api(`/api/runs/${id}`, jsonInit("POST", { action: a, ...extra }));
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
  const hasJudge = run.summary.some((s) => (s.judgedSamples ?? 0) > 0);
  const { judgeable, unjudged } = data;
  function startJudge() {
    if (unjudged > 0) return action("judge");
    if (confirm(`All ${judgeable} transcripts are already judged. Re-judge all of them? (one OpenAI call per transcript with errors)`)) action("judge", { force: true });
  }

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
            {!data.active && run.done > 0 && (
              <Button
                variant="secondary"
                disabled={!!data.judging}
                onClick={startJudge}
                title="LLM-as-a-judge: an OpenAI model classifies every WER error by severity (not an error / minor / major / critical) and scores meaning fidelity"
              >
                {data.judging ? `Judging… ${run.judgeDone ?? 0}/${run.judgeTotal ?? 0}` : unjudged > 0 && unjudged < judgeable ? `LLM judge (${unjudged} left)` : hasJudge ? "Re-judge" : "LLM judge"}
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
      {data.judging && (
        <div className="mb-4 flex items-center gap-3 text-sm">
          <span className="rounded bg-violet-100 px-1.5 py-0.5 text-xs font-medium text-violet-800 dark:bg-violet-900/50 dark:text-violet-200">LLM judge</span>
          <div className="h-2 flex-1 overflow-hidden rounded bg-zinc-200 dark:bg-zinc-800">
            <div className="h-full bg-violet-600 transition-all" style={{ width: `${run.judgeTotal ? ((run.judgeDone ?? 0) / run.judgeTotal) * 100 : 0}%` }} />
          </div>
          <span className="tabular-nums text-zinc-500">{run.judgeDone ?? 0}/{run.judgeTotal ?? 0}</span>
        </div>
      )}
      {!data.judging && run.judgeError && (
        <div className="mb-4"><ErrorNote error={run.judgeError} /></div>
      )}
      {!run.error && run.failed > 0 && !data.active && (
        <div className="mb-4">
          <ErrorNote error={`${run.failed} of ${run.done} transcriptions failed. First error: ${data.firstError || "see below"}`} />
        </div>
      )}
      {data.missingRefs > 0 && (
        <p className="my-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          {data.missingRefs} sample(s) have no reference transcript, so WER/CER can&apos;t be measured for them.{" "}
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
              {hasJudge && (
                <>
                  <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom border-l border-zinc-200 text-right dark:border-zinc-800")} title="LLM judge: mean 0–100 meaning-fidelity score">Judge ↑</th>
                  <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")} title="Judged WER: only the word errors the LLM judge says are real errors (minor/major/critical) ÷ reference words">jWER ↓</th>
                  <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")} title="Share of transcripts whose meaning the judge says is preserved">Meaning ↑</th>
                  <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right")} title="Error spans by severity: critical / major / minor">Crit / Maj / Min</th>
                </>
              )}
              <th rowSpan={hasCter ? 2 : 1} className={cx(thCls, "align-bottom text-right", (hasCter || hasJudge) && "border-l border-zinc-200 dark:border-zinc-800")} title="Inverse real-time factor: seconds of audio per second of processing">RTFx ↑</th>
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
                {hasJudge && (
                  <>
                    <td className={cx(tdCls, "border-l border-zinc-200 text-right font-semibold dark:border-zinc-800")} title={`${s.judgedSamples ?? 0} transcript(s) judged`}>{fmt.num(s.judgeScore, 1)}</td>
                    <td className={`${tdCls} text-right`}>{fmt.pct(s.jwer)}</td>
                    <td className={`${tdCls} text-right`}>{fmt.pct(s.meaningPreserved)}</td>
                    <td className={`${tdCls} text-right`}>
                      <span className={cx((s.judgeCritical ?? 0) > 0 && "font-semibold text-red-600")}>{s.judgeCritical ?? 0}</span>
                      {" / "}
                      <span className={cx((s.judgeMajor ?? 0) > 0 && "text-orange-600")}>{s.judgeMajor ?? 0}</span>
                      {" / "}
                      {s.judgeMinor ?? 0}
                    </td>
                  </>
                )}
                <td className={cx(tdCls, "text-right", (hasCter || hasJudge) && "border-l border-zinc-200 dark:border-zinc-800")}>{fmt.num(s.rtfx, 1)}</td>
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
          {hasJudge && <> Judge = mean LLM meaning-fidelity score (0–100); jWER = WER counting only differences the LLM judge calls real errors; Crit/Maj/Min = error spans by judged severity.</>}
        </p>
      </Card>

      <FormFillPanel runId={id} runActive={data.active} datasetId={run.datasetId._id} requested={run.formFill} />

      <Card
        title={`Per-sample comparison (${list.data?.total ?? data.sampleCount})`}
        actions={
          <>
            <Input placeholder="Search…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} className="w-48" />
            <Select value={filter} onChange={(e) => { setFilter(e.target.value as typeof filter); setPage(0); }} className="w-40">
              <option value="all">All samples</option>
              <option value="worst">Worst WER first</option>
              <option value="errors">Has errors</option>
              {hasJudge && <option value="critical">Judge: critical/major first</option>}
            </Select>
            <Select value={view} onChange={(e) => setView(e.target.value as typeof view)} className="w-36">
              <option value="diff">Diff view</option>
              <option value="raw">Raw output</option>
            </Select>
          </>
        }
      >
        <p className="mb-3 text-xs text-zinc-500">
          Click a sample to open its transcripts, clinical terms and form fill.
          {view === "diff" && (
            <>
              {" "}Diff on normalized text: <span className="rounded bg-amber-100 px-1 dark:bg-amber-900/50">substitution</span>{" "}
              <span className="rounded bg-sky-100 px-1 dark:bg-sky-900/50">insertion</span>{" "}
              <span className="rounded bg-red-100 px-1 line-through dark:bg-red-900/50">deletion</span> (hover for the reference word).
            </>
          )}
        </p>
        <ErrorNote error={list.error} />
        {!list.data ? (
          <p className="text-sm text-zinc-500">Loading samples…</p>
        ) : !list.data.rows.length ? (
          <p className="text-sm text-zinc-500">No samples match.</p>
        ) : (
          <div className="space-y-2">
            {list.data.rows.map((s) => {
              const isOpen = open.has(s._id);
              return (
                <div key={s._id} className="rounded-md border border-zinc-200 dark:border-zinc-800">
                  <button
                    type="button"
                    onClick={() => toggle(s._id)}
                    className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 bg-zinc-50 px-3 py-2 text-left hover:bg-zinc-100 dark:bg-zinc-950 dark:hover:bg-zinc-900"
                  >
                    <span className="w-3 text-xs text-zinc-400">{isOpen ? "▾" : "▸"}</span>
                    <span className="font-mono text-xs">{s.name}</span>
                    <span className="text-xs text-zinc-500">{fmt.dur(s.durationSec)}</span>
                    <span className="ml-auto flex flex-wrap gap-2">
                      {data.models.map((m) => <BriefChip key={m._id} name={m.name} b={s.results.find((r) => r.modelId === m._id)} hasRef={s.hasRef} />)}
                    </span>
                  </button>
                  {isOpen && <SampleDetail runId={id} sampleId={s._id} view={view} />}
                </div>
              );
            })}
          </div>
        )}
        {list.data && <Pager page={page} total={list.data.total} limit={PAGE} onPage={setPage} />}
      </Card>
    </>
  );
}

/** One model's numbers on a collapsed sample row. */
function BriefChip({ name, b, hasRef }: { name: string; b?: Brief; hasRef: boolean }) {
  if (!b) return <span className="rounded border border-zinc-200 px-1.5 py-0.5 text-xs text-zinc-400 dark:border-zinc-800">{name}: pending…</span>;
  if (b.error) return <span className="rounded border border-red-200 px-1.5 py-0.5 text-xs text-red-600 dark:border-red-900" title={b.error}>{name}: failed</span>;
  return (
    <span className="rounded border border-zinc-200 px-1.5 py-0.5 text-xs tabular-nums dark:border-zinc-800">
      <span className="font-medium">{name}</span>{" "}
      {hasRef ? <span className={cx((b.wer ?? 0) > 0.2 ? "text-red-600" : (b.wer ?? 0) > 0 ? "text-amber-600" : "text-emerald-600")} title="WER">{fmt.pct(b.wer)}</span> : <span className="text-zinc-400">no ref</span>}
      {b.termCount > 0 && <span className={cx("ml-1.5", b.termErrors ? "text-red-600" : "text-emerald-600")} title={`CTER: ${b.termErrors} of ${b.termCount} clinical terms wrong`}>CTER {fmt.pct(b.termErrors / b.termCount)}</span>}
      {b.judgeScore != null && <span className={cx("ml-1.5", b.judgeCritical ? "font-semibold text-red-600" : "text-violet-600")} title="LLM judge score (0–100)">J {b.judgeScore}{b.judgeCritical > 0 && " ⚠"}</span>}
      {b.formFillAccuracy != null && <span className="ml-1.5 text-teal-600" title="Form-fill accuracy">FF {fmt.pct(b.formFillAccuracy)}</span>}
    </span>
  );
}

/** An opened sample, loaded on demand: reference + clinical terms, each model's transcript, then the form fill. */
function SampleDetail({ runId, sampleId, view }: { runId: string; sampleId: string; view: "diff" | "raw" }) {
  const { data, error } = useApi<SampleDetailData>(`/api/runs/${runId}/samples/${sampleId}`);
  if (error) return <div className="p-3"><ErrorNote error={error} /></div>;
  if (!data) return <p className="px-3 py-3 text-sm text-zinc-500">Loading transcripts…</p>;
  const { sample } = data;
  const hasFill = !!data.scenario || data.results.some((r) => r.formFill || r.formFillError);
  // One column per transcript × fill model; the fill model is named only when more than one has run.
  const fillModels = [...new Set(data.results.flatMap((r) => (r.fills ?? []).map((f) => f.model)))];
  const fillSources = data.results.flatMap((r) => {
    const fills = r.fills?.length ? r.fills : r.formFill ? [r.formFill] : [];
    const label = (m: string) => (fillModels.length > 1 ? `${r.modelName} · ${m}` : r.modelName);
    const errs = (r.fillErrors ?? []).filter((e) => !fills.some((f) => f.model.replace(/[.$]/g, "_") === e.model));
    if (!fills.length && !errs.length) return [{ name: r.modelName, fill: null, error: r.formFillError }];
    return [...fills.map((f) => ({ name: label(f.model), fill: f })), ...errs.map((e) => ({ name: label(e.model), fill: null, error: e.error }))];
  });
  return (
    <div className="space-y-3 px-3 py-3 text-sm">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 text-zinc-600 dark:text-zinc-400">
          <span className="mr-2 text-xs font-semibold uppercase text-zinc-400">Reference</span>
          {sample.reference || <i>(none)</i>}
          {sample.findings.length > 0 && (
            <div className="mt-1.5">
              <span className="mr-2 text-xs font-semibold uppercase text-zinc-400">Clinical terms</span>
              <FindingChips findings={sample.findings} reference={sample.reference} />
            </div>
          )}
        </div>
        <audio controls preload="none" src={`/api/samples/${sample._id}/audio`} className="h-8 w-64 shrink-0" />
      </div>
      <table className="w-full">
        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {data.results.map(({ modelId, modelName, result: r }) => (
            <tr key={modelId}>
              <td className="w-48 py-1.5 pr-3 align-top text-xs font-medium">{modelName}</td>
              <td className="w-20 py-1.5 pr-3 align-top text-xs tabular-nums" title="WER">
                {r && !r.error && !sample.reference.trim() ? <span className="text-zinc-400">no ref</span> : r && !r.error ? <span className={cx((r.wer ?? 0) > 0.2 ? "text-red-600" : (r.wer ?? 0) > 0 ? "text-amber-600" : "text-emerald-600")}>{fmt.pct(r.wer)}</span> : ""}
                {r?.judge && (
                  <div className={cx("mt-0.5", r.judge.critical ? "font-semibold text-red-600" : r.judge.score >= 90 ? "text-emerald-600" : "text-violet-600")} title={`LLM judge score (0–100)${r.judge.critical ? ` · ${r.judge.critical} critical error(s)` : ""}`}>
                    J {r.judge.score}
                    {r.judge.critical > 0 && " ⚠"}
                  </div>
                )}
              </td>
              <td className="py-1.5 align-top">
                {!r ? (
                  <span className="text-xs text-zinc-400">pending…</span>
                ) : r.error ? (
                  <span className="text-xs text-red-600">{r.error}</span>
                ) : (
                  <>
                    {view === "diff" ? <Diff r={r} /> : r.hypothesis}
                    {r.judge && <JudgeBlock j={r.judge} />}
                    {!r.judge && r.judgeError && <div className="mt-1 text-xs text-red-600">Judge failed: {r.judgeError}</div>}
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
                {r && !r.error && r.termCount ? <span className={cx(r.termErrors ? "text-red-600" : "text-emerald-600")}>CTER {fmt.pct((r.termErrors ?? 0) / r.termCount)}</span> : ""}
              </td>
              <td className="w-20 py-1.5 pl-3 text-right align-top text-xs tabular-nums text-zinc-500" title={timingsTitle(r?.timings)}>
                {r?.latencyMs != null ? `${(r.latencyMs / 1000).toFixed(2)}s` : ""}
                {r?.timings?.transcribedMs != null && <div className="text-[10px] text-zinc-400" title="Server time until speech recognition finished (before note generation)">asr {(r.timings.transcribedMs / 1000).toFixed(1)}s</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {hasFill && (
        <div className="border-t border-zinc-200 pt-3 dark:border-zinc-800">
          <div className="mb-2 text-xs font-semibold uppercase text-zinc-400">Form fill</div>
          <FormFillGrid sources={fillSources} baseline={data.scenario?.baseline} scenario={data.scenario} />
        </div>
      )}
    </div>
  );
}
