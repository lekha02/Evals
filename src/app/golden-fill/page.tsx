"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { FormFillGrid, type Fill } from "@/components/FormFillPanel";
import { Badge, Button, Card, ErrorNote, PageHeader, Select, api, cx, fmt, jsonInit, tdCls, thCls, useApi } from "@/components/ui";

type Config = { models: string[]; defaultModel: string; graderModel: string; skill: string };
type DatasetItem = { _id: string; name: string; language: string; scenarios: number; withGroundTruth: number };
type Summary = {
  name: string;
  transcripts: number;
  fields: number;
  filled: number;
  right: number;
  correct: number;
  correctEmpty: number;
  partial: number;
  incorrect: number;
  missed: number;
  accuracy: number | null;
  recall: number | null;
  extrasRecall: number | null;
};
type RowFill = { accuracy: number | null; recall: number | null } | { error: string };
type Data = Config & {
  dataset: { _id: string; name: string };
  job: { model: string; done: number; total: number; failed: number; error: string; running: boolean } | null;
  scenarios: number;
  withGroundTruth: number;
  fillModels: string[]; // fill models that have run on this dataset
  byModel: { model: string; summary: Summary[] }[];
  rows: { _id: string; name: string; groundTruth: "scenario" | "reference_fill"; fills: Record<string, RowFill> }[];
};

/**
 * Golden-transcript form fill: each scenario's form filled from its ground-truth transcript, not from an ASR
 * transcript, so the fill model is measured without ASR errors (src/lib/goldenFill.ts).
 */
export default function GoldenFillPage() {
  const list = useApi<Config & { datasets: DatasetItem[] }>("/api/golden-fill");
  const [picked, setPicked] = useState("");
  const datasetId = picked || list.data?.datasets[0]?._id || "";

  return (
    <>
      <PageHeader
        title="Golden-transcript form fill"
        sub="Fills each scenario's form from its ground-truth (golden) transcript instead of each ASR model's transcript, so the fill model is scored without ASR errors. Compare with a run's form fill to see how much accuracy the ASR loses."
      />
      <ErrorNote error={list.error} />
      {list.data && !list.data.datasets.length && (
        <Card>
          <p className="text-sm text-zinc-500">
            No dataset has completed scenarios with a form yet. Create scenarios on the <Link className="text-indigo-600 hover:underline" href="/scenarios">Scenarios</Link> page,
            or link an uploaded dataset to a form from a run&apos;s form-fill card.
          </p>
        </Card>
      )}
      {!!list.data?.datasets.length && (
        <div className="mb-4 flex items-end gap-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">Dataset</span>
            <Select value={datasetId} onChange={(e) => setPicked(e.target.value)} className="w-96">
              {list.data.datasets.map((d) => (
                <option key={d._id} value={d._id}>
                  {d.name} ({d.scenarios} scenarios, {d.withGroundTruth} with ground truth)
                </option>
              ))}
            </Select>
          </label>
        </div>
      )}
      {datasetId && <DatasetGoldenFill key={datasetId} datasetId={datasetId} />}
    </>
  );
}

function DatasetGoldenFill({ datasetId }: { datasetId: string }) {
  const [poll, setPoll] = useState(false);
  const { data, error, reload } = useApi<Data>(`/api/golden-fill?datasetId=${datasetId}`, poll ? 2500 : undefined);
  const [picked, setPicked] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const running = !!data?.job?.running;
  if (data && poll !== running) setPoll(running);
  const model = picked || data?.defaultModel || "";
  const done = (m: string) => !!data?.byModel.some((b) => b.model === m);

  async function start(force: boolean) {
    if (force && !confirm(`Redo the ${model} golden fill for every scenario? (2 LLM calls per scenario)`)) return;
    setActionError(null);
    try {
      await api("/api/golden-fill", jsonInit("POST", { datasetId, model, force }));
      setPoll(true);
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    }
  }

  if (!data) return <ErrorNote error={error} />;
  const fillModels = data.byModel.map((b) => b.model);

  return (
    <>
      <Card
        title="Fill from the golden transcript"
        className="mb-6"
        actions={
          !running && (
            <>
              <Select value={model} onChange={(e) => setPicked(e.target.value)} className="w-44" title="Model that fills the form">
                {data.models.map((m) => <option key={m} value={m}>{m}{done(m) ? " ✓" : ""}</option>)}
              </Select>
              <Button onClick={() => start(done(model))}>{done(model) ? `Redo with ${model}` : `Fill with ${model}`}</Button>
            </>
          )
        }
      >
        {running && data.job && (
          <div className="mb-4 flex items-center gap-3 text-sm">
            <div className="h-2 flex-1 overflow-hidden rounded bg-zinc-200 dark:bg-zinc-800">
              <div className="h-full bg-amber-500 transition-all" style={{ width: `${data.job.total ? (data.job.done / data.job.total) * 100 : 0}%` }} />
            </div>
            <span className="tabular-nums text-zinc-500">{data.job.model} · {data.job.done}/{data.job.total}</span>
          </div>
        )}
        <ErrorNote error={actionError || (!running ? data.job?.error : null)} />
        {!data.byModel.length ? (
          <p className="text-sm text-zinc-500">
            {data.scenarios} scenario(s), {data.withGroundTruth} with ground truth. Pick a model and click Fill to fill each form from its golden transcript and grade it.
          </p>
        ) : (
          <div className="-mx-4 overflow-x-auto px-4">
            <table className="w-full whitespace-nowrap text-sm">
              <thead>
                <tr>
                  <th className={thCls}>Fill model</th>
                  <th className={thCls}>Graded against</th>
                  <th className={`${thCls} text-right`}>Scenarios</th>
                  <th className={`${thCls} text-right`} title="Form fields scored (summed over the scenarios)">Fields</th>
                  <th className={`${thCls} text-right`} title="Fields the fill gave a value">Filled</th>
                  <th className={`${thCls} text-right`} title="Correct values + fields correctly left empty">Correct</th>
                  <th className={`${thCls} text-right`} title="Mean field score over scored fields (1 correct or correctly empty, 0.5 partial)">Accuracy ↑</th>
                  <th className={`${thCls} text-right`} title="Score of expected fields ÷ fields that should be filled">Recall ↑</th>
                  <th className={`${thCls} text-right`} title="correct / partial / incorrect">✓ / ½ / ✗</th>
                  <th className={`${thCls} text-right`} title="Expected a value but the field stayed empty">Omission</th>
                  <th className={`${thCls} text-right`} title="Ground-truth facts outside the form that the fill captured">Extras captured</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-zinc-800">
                {data.byModel.map((b) => (
                  <Fragment key={b.model}>
                    {b.summary.map((s, i) => (
                      <tr key={s.name} className={cx(i === 0 && "border-t-2 border-zinc-300 dark:border-zinc-700")}>
                        <td className={cx(tdCls, "font-mono text-xs", i > 0 && "text-transparent")}>{b.model}</td>
                        <td className={`${tdCls} font-medium`}>{s.name}</td>
                        <td className={`${tdCls} text-right`}>{s.transcripts}</td>
                        <td className={`${tdCls} text-right`}>{s.fields}</td>
                        <td className={`${tdCls} text-right`}>{s.filled}</td>
                        <td className={`${tdCls} text-right`} title={`${s.correct} correct values + ${s.correctEmpty} correctly left empty`}>{s.right}</td>
                        <td className={`${tdCls} text-right font-semibold`}>{fmt.pct(s.accuracy)}</td>
                        <td className={`${tdCls} text-right`}>{fmt.pct(s.recall)}</td>
                        <td className={`${tdCls} text-right`}>{s.correct} / {s.partial} / <span className={cx(s.incorrect > 0 && "text-red-600")}>{s.incorrect}</span></td>
                        <td className={`${tdCls} text-right`}>{s.missed}</td>
                        <td className={`${tdCls} text-right`}>{fmt.pct(s.extrasRecall)}</td>
                      </tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.scenarios > data.withGroundTruth && (
          <p className="mt-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-800 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-300">
            {data.scenarios - data.withGroundTruth} scenario(s) have no ground truth. They are graded against the reference fill: the same golden transcript filled by the grader model ({data.graderModel}).
            That score only shows agreement with the grader model, and {data.graderModel}&apos;s own fill will score close to 100%. Add ground truth on each scenario&apos;s page for a real score.
          </p>
        )}
        <p className="mt-2 text-xs text-zinc-500">
          Same skill (<code>{data.skill}</code>) and grader (<b>{data.graderModel}</b>) as a run&apos;s form fill, so these scores compare directly with the ASR-transcript fills.
        </p>
      </Card>

      {fillModels.length > 0 && (
        <Card title="Per scenario" className="mb-6">
          <div className="-mx-4 overflow-x-auto px-4">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className={thCls}>Scenario</th>
                  {fillModels.map((m) => <th key={m} className={`${thCls} text-right font-mono`}>{m}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 tabular-nums dark:divide-zinc-800">
                {data.rows.map((r) => (
                  <Fragment key={r._id}>
                    <tr className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900" onClick={() => setOpen(open === r._id ? null : r._id)}>
                      <td className={tdCls}>
                        <span className="mr-1 text-zinc-400">{open === r._id ? "▾" : "▸"}</span>
                        <span className="font-medium">{r.name}</span>
                        {r.groundTruth === "reference_fill" && <span className="ml-2"><Badge tone="bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300">no ground truth</Badge></span>}
                      </td>
                      {fillModels.map((m) => {
                        const f = r.fills[m];
                        return (
                          <td key={m} className={`${tdCls} text-right`}>
                            {!f ? <span className="text-zinc-400">—</span> : "error" in f ? <span className="text-red-600" title={f.error}>error</span> : fmt.pct(f.accuracy)}
                          </td>
                        );
                      })}
                    </tr>
                    {open === r._id && (
                      <tr>
                        <td colSpan={fillModels.length + 1} className="bg-zinc-50 px-3 py-3 dark:bg-zinc-900/50">
                          <ScenarioDetail id={r._id} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}

type Detail = { _id: string; name: string; reference: string; baseline: boolean; fills: Fill[]; errors: { key: string; error: string }[] };

function ScenarioDetail({ id }: { id: string }) {
  const { data, error } = useApi<Detail>(`/api/golden-fill/scenarios/${id}`);
  const [showRef, setShowRef] = useState(false);
  if (!data) return <ErrorNote error={error} />;
  return (
    <div className="space-y-3">
      <button className="text-xs text-indigo-600 hover:underline" onClick={() => setShowRef(!showRef)}>
        {showRef ? "Hide" : "Show"} golden transcript
      </button>
      {showRef && <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-950">{data.reference}</pre>}
      <FormFillGrid
        sources={[...data.fills.map((f) => ({ name: f.model, fill: f })), ...data.errors.map((e) => ({ name: e.key, fill: null, error: e.error }))]}
        baseline={data.baseline}
        scenario={{ _id: data._id, name: data.name }}
      />
    </div>
  );
}
