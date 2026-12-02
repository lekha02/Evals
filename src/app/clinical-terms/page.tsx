"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { labelTone } from "@/components/Findings";
import { Button, Card, ErrorNote, Input, PageHeader, Select, cx, fmt, tdCls, thCls, useApi } from "@/components/ui";
import { labelName } from "@/lib/findings";

type Row = {
  runId: string;
  runName: string;
  modelId: string;
  modelName: string;
  term: string;
  label: string;
  heard: string | null;
  count: number;
  samples: { _id: string; name: string }[];
};
type Data = {
  run: string | null;
  runs: { _id: string; name: string; createdAt: string }[];
  models: { _id: string; name: string }[];
  totals: { modelId: string; modelName: string; terms: number; errors: number }[];
  rows: Row[];
};

function heardText(h: string | null) {
  return h == null ? "" : h || "(missing)";
}

function csvCell(v: unknown) {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default function ClinicalTermsPage() {
  const [run, setRun] = useState<string>("");
  const [model, setModel] = useState("");
  const [label, setLabel] = useState("");
  const [q, setQ] = useState("");
  const url = `/api/clinical-terms?${new URLSearchParams({ ...(run ? { run } : {}), ...(model ? { model } : {}) })}`;
  const { data, error } = useApi<Data>(url);

  const labels = useMemo(() => [...new Set((data?.rows ?? []).map((r) => r.label))].sort(), [data?.rows]);
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (data?.rows ?? []).filter(
      (r) =>
        (!label || r.label === label) &&
        (!t || r.term.toLowerCase().includes(t) || (r.heard ?? "").toLowerCase().includes(t) || r.samples.some((s) => s.name.toLowerCase().includes(t)))
    );
  }, [data?.rows, label, q]);
  const allRuns = data?.run === "all";
  const missedTotal = rows.reduce((a, r) => a + r.count, 0);

  function exportCsv() {
    const cols = ["run", "model", "term", "label", "detected_as", "times", "samples"];
    const lines = rows.map((r) =>
      [r.runName, r.modelName, r.term, r.label, heardText(r.heard), r.count, r.samples.map((s) => s.name).join("; ")].map(csvCell).join(",")
    );
    const blob = new Blob([[cols.join(","), ...lines].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "wrong-clinical-terms.csv";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <>
      <PageHeader
        title="Wrong clinical terms"
        sub="Every clinical finding a model didn't transcribe exactly, and what it wrote instead. Comes from the clinical findings uploaded with each dataset."
        actions={<Button variant="secondary" disabled={!rows.length} onClick={exportCsv}>Export CSV</Button>}
      />
      <ErrorNote error={error} />
      {data && !data.runs.length ? (
        <Card>
          <p className="text-sm text-zinc-500">
            No scored clinical findings yet. Upload clinical findings on a <Link className="text-indigo-600 hover:underline" href="/datasets">dataset</Link>, then run it (or click Rescore on an existing run).
          </p>
        </Card>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Select value={run || data?.run || ""} onChange={(e) => { setRun(e.target.value); setModel(""); }} className="w-72">
              {data?.runs.map((r) => (
                <option key={r._id} value={r._id}>{r.name} · {fmt.date(r.createdAt)}</option>
              ))}
              <option value="all">All runs</option>
            </Select>
            <Select value={model} onChange={(e) => setModel(e.target.value)} className="w-56">
              <option value="">All models</option>
              {data?.models.map((m) => <option key={m._id} value={m._id}>{m.name}</option>)}
            </Select>
            <Select value={label} onChange={(e) => setLabel(e.target.value)} className="w-48">
              <option value="">All labels</option>
              {labels.map((l) => <option key={l} value={l}>{labelName(l)}</option>)}
            </Select>
            <Input placeholder="Search term, output or sample…" value={q} onChange={(e) => setQ(e.target.value)} className="w-64" />
            {data && data.run !== "all" && (
              <Link href={`/runs/${data.run}`} className="ml-auto text-sm text-indigo-600 hover:underline">Open run →</Link>
            )}
          </div>

          {!!data?.totals.length && (
            <div className="mb-4 flex flex-wrap gap-3">
              {data.totals.map((t) => (
                <div key={t.modelId} className="rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900">
                  <div className="font-medium">{t.modelName}</div>
                  <div className="tabular-nums text-zinc-500">
                    <span className="font-semibold text-zinc-900 dark:text-zinc-100">{fmt.pct(t.terms ? t.errors / t.terms : null)}</span> CTER · {t.errors} wrong of {t.terms} terms
                  </div>
                </div>
              ))}
            </div>
          )}

          <Card title={`${rows.length} distinct errors · ${missedTotal} missed occurrences`}>
            {!data ? (
              <p className="text-sm text-zinc-500">Loading…</p>
            ) : !rows.length ? (
              <p className="text-sm text-zinc-500">No wrong clinical terms{q || label || model ? " match these filters" : ""}.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr>
                      <th className={thCls}>Clinical term (reference)</th>
                      <th className={thCls}>Label</th>
                      <th className={thCls}>Model</th>
                      <th className={thCls}>Detected as</th>
                      <th className={thCls}>Times</th>
                      <th className={thCls}>Samples</th>
                      {allRuns && <th className={thCls}>Run</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                    {rows.map((r, i) => (
                      <tr key={i}>
                        <td className={`${tdCls} font-medium`}>{r.term}</td>
                        <td className={tdCls}>
                          <span className={cx("whitespace-nowrap rounded px-1.5 py-0.5 text-xs", labelTone(r.label))}>{labelName(r.label)}</span>
                        </td>
                        <td className={`${tdCls} whitespace-nowrap`}>{r.modelName}</td>
                        <td className={tdCls}>
                          {r.heard == null ? (
                            <span className="text-xs text-zinc-400" title="Scored before this was recorded. Rescore the run.">— rescore run</span>
                          ) : r.heard ? (
                            <span className="rounded bg-amber-100 px-1 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">{r.heard}</span>
                          ) : (
                            <span className="rounded bg-red-100 px-1 text-red-800 italic dark:bg-red-900/50 dark:text-red-200">(missing)</span>
                          )}
                        </td>
                        <td className={`${tdCls} tabular-nums`}>{r.count}</td>
                        <td className={`${tdCls} max-w-xs font-mono text-xs text-zinc-500`} title={r.samples.map((s) => s.name).join("\n")}>
                          {r.samples.slice(0, 3).map((s) => s.name).join(", ")}
                          {r.samples.length > 3 && ` +${r.samples.length - 3} more`}
                        </td>
                        {allRuns && (
                          <td className={`${tdCls} whitespace-nowrap`}>
                            <Link href={`/runs/${r.runId}`} className="text-indigo-600 hover:underline">{r.runName}</Link>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
    </>
  );
}
