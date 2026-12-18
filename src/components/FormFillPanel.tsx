"use client";

import { Fragment, useState } from "react";
import { Button, Card, ErrorNote, Select, api, cx, fmt, jsonInit, tdCls, thCls, useApi } from "./ui";

type FieldValue = string | string[] | null;
type Status = "correct" | "partial" | "incorrect" | "missed" | "hallucinated" | "correct_empty";
export type Fill = {
  model: string;
  fields: { key: string; label: string; expected: FieldValue; predicted: FieldValue; evidence: string; status: Status; score: number; note: string }[];
  filled: string[];
  unfilled: string[];
  otherInfo: { text: string; category: string }[];
  extras: { text: string; category: string; captured: boolean }[];
  accuracy: number;
  f1: number | null;
  groundTruth?: "scenario" | "reference_fill";
};
type Summary = { name: string; modelId: string; transcripts: number; fields: number; accuracy: number | null; recall: number | null; correct: number; partial: number; incorrect: number; missed: number; hallucinated: number; correctEmpty?: number; filled?: number; right?: number; extrasRecall: number | null };
type Data = {
  status: string;
  done: number;
  total: number;
  failed: number;
  error: string;
  running: boolean;
  runningModel: string;
  models: string[]; // fill models to choose from (FORMFILL_MODELS)
  defaultModel: string;
  graderModel: string;
  skill: string;
  scenarioSamples: number;
  baselineSamples?: number;
  byModel: { model: string; summary: Summary[] }[]; // one entry per fill model that has run
};

const TONE: Record<Status, string> = {
  correct: "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200",
  correct_empty: "text-zinc-400",
  partial: "bg-yellow-50 text-yellow-900 dark:bg-yellow-950/40 dark:text-yellow-200",
  incorrect: "bg-red-50 text-red-900 dark:bg-red-950/40 dark:text-red-200",
  missed: "bg-orange-50 text-orange-900 dark:bg-orange-950/40 dark:text-orange-200",
  hallucinated: "text-zinc-400 line-through", // ground truth empty, fill gave a value: not scored
};
const STATUS_LABEL: Record<Status, string> = {
  correct: "correct",
  correct_empty: "correct empty",
  partial: "partial",
  incorrect: "incorrect",
  missed: "omission",
  hallucinated: "not scored (empty ground truth)",
};
/** Accuracy over the scored fields only (hallucinated ones are left out; older stored accuracies included them). */
const scoredAccuracy = (fields: { status: Status; score: number }[]) => {
  const scored = fields.filter((f) => f.status !== "hallucinated");
  return scored.length ? scored.reduce((a, f) => a + f.score, 0) / scored.length : null;
};
const show = (v: FieldValue) => (Array.isArray(v) ? v.join("; ") : v ?? "");

/** Form-fill results for a run whose dataset has generated scenarios (src/lib/formfill.ts). */
export function FormFillPanel({ runId, runActive, datasetId, requested }: { runId: string; runActive: boolean; datasetId: string; requested?: boolean }) {
  const [poll, setPoll] = useState(false);
  const { data, error, reload } = useApi<Data>(`/api/runs/${runId}/formfill`, poll || runActive ? 3000 : undefined);
  const [actionError, setActionError] = useState<string | null>(null);
  const [picked, setPicked] = useState("");
  if (data && poll !== data.running) setPoll(data.running);
  const model = picked || data?.defaultModel || "";

  async function start(force: boolean) {
    if (force && !confirm(`Redo the ${model} form fill for every transcript? (2 OpenAI calls per transcript)`)) return;
    setActionError(null);
    try {
      await api(`/api/runs/${runId}/formfill`, jsonInit("POST", { force, model }));
      setPoll(true);
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    }
  }

  if (!data) return error ? <ErrorNote error={error} /> : null;
  if (!data.scenarioSamples) {
    // Nothing to fill: the samples aren't linked to a form. Show this when form fill was asked for (or failed).
    if (!requested && !data.error) return null;
    return <LinkToForm datasetId={datasetId} runActive={runActive} onLinked={() => start(false)} />;
  }
  const hasAny = data.byModel.some((b) => b.summary.some((s) => s.transcripts > 0));
  const done = (m: string) => data.byModel.some((b) => b.model === m && b.summary.some((s) => s.transcripts > 0));
  const compare = data.byModel.length > 1;

  return (
    <Card
      title="Form fill (transcript → structured form)"
      className="mb-6"
      actions={
        <>
          {!runActive && !data.running && (
            <>
              <Select value={model} onChange={(e) => setPicked(e.target.value)} className="w-44" title="Model that fills the form">
                {data.models.map((m) => <option key={m} value={m}>{m}{done(m) ? " ✓" : ""}</option>)}
              </Select>
              <Button variant="secondary" onClick={() => start(done(model))}>{done(model) ? `Redo with ${model}` : `Fill with ${model}`}</Button>
            </>
          )}
          {hasAny && <a href={`/api/runs/${runId}/formfill?format=csv`}><Button variant="secondary">CSV</Button></a>}
        </>
      }
    >
      {data.running && (
        <div className="mb-4 flex items-center gap-3 text-sm">
          <div className="h-2 flex-1 overflow-hidden rounded bg-zinc-200 dark:bg-zinc-800">
            <div className="h-full bg-teal-600 transition-all" style={{ width: `${data.total ? (data.done / data.total) * 100 : 0}%` }} />
          </div>
          <span className="tabular-nums text-zinc-500">{data.runningModel && `${data.runningModel} · `}{data.done}/{data.total}</span>
        </div>
      )}
      <ErrorNote error={actionError || (!data.running ? data.error : null)} />
      {!hasAny ? (
        <p className="text-sm text-zinc-500">
          {data.scenarioSamples} sample(s) come from generated scenarios. {runActive ? "The form fill runs after transcription if it was enabled for this run." : "Click Run form fill to fill each scenario's form from every transcript and score it against the ground truth."}
        </p>
      ) : (
        <>
          <div className="-mx-4 overflow-x-auto px-4">
            <table className="w-full whitespace-nowrap text-sm">
              <thead>
                <tr>
                  {compare && <th className={thCls} title="Model that filled the form">Fill model</th>}
                  <th className={thCls}>Transcript source</th>
                  <th className={`${thCls} text-right`} title="Form fields scored (summed over the scenarios in this row)">Fields</th>
                  <th className={`${thCls} text-right`} title="Fields the fill gave a value">Filled</th>
                  <th className={`${thCls} text-right`} title="Fields fully right: correct values + fields correctly left empty">Correct</th>
                  <th className={`${thCls} text-right`} title="Mean field score over all fields (1 correct or correctly empty, 0.5 partial)">Accuracy ↑</th>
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
                  <tr key={s.modelId} className={cx(compare && i === 0 && "border-t-2 border-zinc-300 dark:border-zinc-700")}>
                    {compare && <td className={cx(tdCls, "font-mono text-xs", i > 0 && "text-transparent")}>{b.model}</td>}
                    <td className={`${tdCls} font-medium`}>{s.name}<span className="ml-1 text-xs font-normal text-zinc-400">{s.transcripts}</span></td>
                    <td className={`${tdCls} text-right`}>{s.fields}</td>
                    <td className={`${tdCls} text-right`}>{s.filled ?? "—"}</td>
                    <td className={`${tdCls} text-right`} title={s.right != null ? `${s.correct} correct values + ${s.correctEmpty ?? 0} correctly left empty` : undefined}>{s.right ?? "—"}</td>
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
          {(data.baselineSamples ?? 0) > 0 && (
            <p className="mt-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-800 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-300">
              {data.baselineSamples} scenario(s) have no ground truth (audio-only transcripts). For those, each form fill is scored against the form fill of the reference transcript (by the grader model, {data.graderModel}): accuracy = agreement with that fill, omission = the reference fill had a value and the model&apos;s didn&apos;t; fields the model filled where the reference fill was empty are not scored. Add ground truth on the scenario page to score it.
            </p>
          )}

          <p className="mt-2 text-xs text-zinc-500">
            {!compare && data.byModel[0] && <>Filled by <b>{data.byModel[0].model}</b>. Pick another model above and fill again to compare. </>}
            Instructions: skill <code>{data.skill}</code>. Graded by <b>{data.graderModel}</b> for every fill model.
            Open a sample in <b>Per-sample comparison</b> below to see its form fill field by field{compare ? ", per fill model" : ""}.
          </p>
        </>
      )}
    </Card>
  );
}

/** Shown when the run's samples aren't linked to a form: pick one and link them (keeps the uploaded audio). */
function LinkToForm({ datasetId, runActive, onLinked }: { datasetId: string; runActive: boolean; onLinked: () => void }) {
  const forms = useApi<{ _id: string; name: string; fields: { scribeEligible?: boolean }[] }[]>("/api/forms");
  const [formId, setFormId] = useState("");
  const [scope, setScope] = useState<"all" | "scribe">("all");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const chosen = formId || forms.data?.[0]?._id || "";
  const form = forms.data?.find((f) => f._id === chosen);
  async function link() {
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/datasets/${datasetId}/link-form`, jsonInit("POST", { formTemplateId: chosen, scope }));
      onLinked();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }
  return (
    <Card title="Form fill (transcript → structured form)" className="mb-6">
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Nothing was form-filled: this dataset&apos;s samples aren&apos;t linked to a form (they were uploaded on the Datasets page, not created on the Scenarios page), so there&apos;s no form to fill.
        Link them to a form below. The uploaded audio, reference transcript and clinical findings stay as they are, and nothing is re-recorded.
        Without ground truth, each model is scored against the form fill of the reference transcript; add ground truth later on each scenario&apos;s page.
      </p>
      {!forms.data?.length ? (
        <p className="mt-3 text-sm text-zinc-500">No forms yet: import one on the Forms page.</p>
      ) : (
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">Form</span>
            <Select value={chosen} onChange={(e) => setFormId(e.target.value)} className="w-80">
              {forms.data.map((f) => <option key={f._id} value={f._id}>{f.name} ({f.fields.length} fields)</option>)}
            </Select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">Fields to test</span>
            <Select value={scope} onChange={(e) => setScope(e.target.value as "all" | "scribe")} className="w-64">
              <option value="all">All fillable fields</option>
              <option value="scribe" disabled={!form?.fields.some((f) => f.scribeEligible)}>Scribe-eligible only</option>
            </Select>
          </label>
          <Button onClick={link} disabled={busy || runActive || !chosen}>{busy ? "Linking…" : "Link samples & run form fill"}</Button>
        </div>
      )}
      <div className="mt-3"><ErrorNote error={err} /></div>
    </Card>
  );
}

export type FillSource = { name: string; fill: Fill | null; error?: string };

/** One sample's form fill, field by field: expected vs every model's value, plus what each fill found outside the form. */
export function FormFillGrid({ sources, baseline, scenario }: { sources: FillSource[]; baseline?: boolean; scenario?: { _id: string; name: string } | null }) {
  const first = sources.find((s) => s.fill?.fields?.length)?.fill;
  if (!first) {
    const errors = sources.filter((s) => s.error);
    return errors.length ? (
      <div className="space-y-1 text-xs text-red-600">{errors.map((s) => <div key={s.name}><b>{s.name}:</b> {s.error}</div>)}</div>
    ) : (
      <p className="text-xs text-zinc-500">No form fill for this sample yet.</p>
    );
  }
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        {(Object.keys(TONE) as Status[]).map((s) => <span key={s} className={cx("rounded px-1.5 py-0.5", TONE[s])}>{STATUS_LABEL[s]}</span>)}
        {scenario && <a className="ml-auto text-indigo-600 hover:underline" href={`/scenarios/${scenario._id}`}>open scenario: {scenario.name}</a>}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr>
              <th className={thCls}>Field</th>
              <th className={thCls} title={baseline ? "No ground truth for this scenario: the reference-transcript fill is used instead" : "Scenario ground truth"}>
                {baseline ? "Expected (= reference fill)" : "Expected"}
              </th>
              {sources.map((s) => (
                <th key={s.name} className={thCls}>
                  {s.name}
                  {s.fill && <span className="ml-1 font-normal">{fmt.pct(scoredAccuracy(s.fill.fields))}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {first.fields.map((any) => (
              <tr key={any.key}>
                <td className={cx(tdCls, "whitespace-nowrap font-medium")}>{any.label}</td>
                <td className={cx(tdCls, any.expected == null && "text-zinc-400")}>{any.expected == null ? "(empty)" : show(any.expected)}</td>
                {sources.map((s) => {
                  const f = s.fill?.fields.find((x) => x.key === any.key);
                  if (!f) return <td key={s.name} className={`${tdCls} text-zinc-400`}>{s.error ? "error" : "—"}</td>;
                  return (
                    <td key={s.name} className={cx(tdCls, TONE[f.status])} title={[STATUS_LABEL[f.status], f.note, f.evidence && `“${f.evidence}”`].filter(Boolean).join("\n")}>
                      {f.predicted == null ? <i>{f.status === "correct_empty" ? "empty ✓" : "empty"}</i> : show(f.predicted)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {sources.map((s) =>
          s.fill ? (
            <div key={s.name} className="rounded-md border border-zinc-200 p-3 text-xs dark:border-zinc-800">
              <div className="mb-1 font-semibold">{s.name}</div>
              <div><b>Filled ({s.fill.filled.length}):</b> {s.fill.filled.join(", ") || "—"}</div>
              <div className="mt-1"><b>Not filled ({s.fill.unfilled.length}):</b> {s.fill.unfilled.join(", ") || "—"}</div>
              <div className="mt-1"><b>Other information found ({s.fill.otherInfo.length}):</b></div>
              <ul className="ml-4 list-disc">{s.fill.otherInfo.map((o, i) => <li key={i}>{o.text} <span className="text-zinc-400">({o.category})</span></li>)}</ul>
              {s.fill.extras.length > 0 && (
                <div className="mt-1">
                  <b>Ground-truth extras:</b>{" "}
                  {s.fill.extras.map((x, i) => <span key={i} className={cx("mr-1 inline-block rounded px-1", x.captured ? "bg-emerald-50 dark:bg-emerald-950/40" : "bg-red-50 line-through dark:bg-red-950/40")} title={x.captured ? "captured" : "not captured"}>{x.text}</span>)}
                </div>
              )}
            </div>
          ) : s.error ? (
            <div key={s.name} className="rounded-md border border-red-200 p-3 text-xs text-red-600 dark:border-red-900"><b>{s.name}:</b> {s.error}</div>
          ) : null
        )}
      </div>
    </div>
  );
}
