"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { FindingChips } from "@/components/Findings";
import { Badge, Button, Card, ErrorNote, PageHeader, Textarea, api, cx, fmt, jsonInit, tdCls, thCls, useApi } from "@/components/ui";
import type { Finding } from "@/lib/findings";
import type { FieldValue, FormField } from "@/lib/forms";

type Scenario = {
  _id: string;
  name: string;
  status: string;
  error: string;
  warnings: string[];
  active: boolean;
  datasetId: { _id: string; name: string };
  sampleId: string | null;
  durationSec: number;
  generationModel: string;
  ttsModel: string;
  createdAt: string;
  params: { targetMinutes: number; coverage: number; setting: string; seed?: string; challenges: string[]; source?: string; linked?: boolean };
  form: { name: string; fields: FormField[] } | null;
  turns: { speaker: string; text: string }[];
  reference: string;
  expected: { key: string; value: FieldValue; evidence: string[] }[];
  extras: { text: string; category: string }[];
  findings: Finding[];
};

const show = (v: FieldValue) => (Array.isArray(v) ? v.join("; ") : v ?? "");
// One colour per speaker number (Speaker 1, 2, …), matching the voice each one gets.
const SPEAKER_TONES = ["text-indigo-700 dark:text-indigo-300", "text-emerald-700 dark:text-emerald-300", "text-sky-700 dark:text-sky-300", "text-amber-700 dark:text-amber-300", "text-rose-700 dark:text-rose-300", "text-violet-700 dark:text-violet-300", "text-teal-700 dark:text-teal-300", "text-orange-700 dark:text-orange-300"];

export default function ScenarioDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [poll, setPoll] = useState(true);
  const { data, error, reload } = useApi<Scenario>(`/api/scenarios/${id}`, poll ? 3000 : undefined);
  const [actionError, setActionError] = useState<string | null>(null);
  if (data && poll !== data.active) setPoll(data.active);

  const [editing, setEditing] = useState<string | null>(null);
  async function saveValues() {
    setActionError(null);
    try {
      const values = JSON.parse(editing ?? "{}");
      await api(`/api/scenarios/${id}`, jsonInit("PATCH", { values }));
      setEditing(null);
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    }
  }
  async function act(action: "resume" | "regenerate" | "revoice" | "reannotate") {
    if (action === "reannotate" && !confirm(data?.expected.length ? "Redo the LLM ground truth for this transcript? Your hand edits are replaced (values given at creation are kept). The audio stays." : "Have the LLM annotate the ground truth (field values, information outside the form, clinical terms for CTER)? The audio stays.")) return;
    if (action === "regenerate" && !confirm("Write a new conversation and ground truth? The current one (and its audio sample) will be replaced.")) return;
    setActionError(null);
    try {
      await api(`/api/scenarios/${id}`, jsonInit("POST", { action }));
      setPoll(true);
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    }
  }
  async function remove() {
    if (!confirm(data?.params.linked ? "Unlink this sample from the form? The recording and its reference stay in the dataset." : "Delete this scenario and its audio sample in the dataset?")) return;
    try {
      await api(`/api/scenarios/${id}`, { method: "DELETE" });
      router.push("/scenarios");
    } catch (e) {
      setActionError((e as Error).message);
    }
  }

  if (error && !data) return <ErrorNote error={error} />;
  if (!data) return <p className="text-sm text-zinc-500">Loading…</p>;
  const fields = data.form?.fields ?? [];
  const exp = new Map(data.expected.map((e) => [e.key, e]));
  const filled = fields.filter((f) => exp.get(f.key)?.value != null);
  const unfilled = fields.filter((f) => exp.get(f.key)?.value == null);
  const provided = data.params.source === "provided";
  const speakerNo = new Map<string, number>();
  for (const t of data.turns) if (!speakerNo.has(t.speaker.trim().toLowerCase())) speakerNo.set(t.speaker.trim().toLowerCase(), speakerNo.size);
  const words = data.reference.trim() ? data.reference.trim().split(/\s+/).length : 0;

  return (
    <>
      <PageHeader
        title={data.name}
        sub={
          <>
            {data.form?.name} · dataset <Link className="text-indigo-600 hover:underline" href={`/datasets/${data.datasetId._id}`}>{data.datasetId.name}</Link>
            {provided ? <> · <b>your transcript</b>{data.expected.length ? (data.generationModel ? ` (ground truth annotated by ${data.generationModel})` : "") : " (audio only, no ground truth)"}</> : data.params.seed && <> · case: {data.params.seed}</>} · {words} words · writer {data.generationModel || "—"} · TTS {data.ttsModel || "—"} · {fmt.date(data.createdAt)}
          </>
        }
        actions={
          !data.active && (
            <>
              {data.status !== "completed" && <Button variant="secondary" onClick={() => act("resume")}>Resume</Button>}
              {data.turns.length > 0 && !data.params.linked && <Button variant="secondary" onClick={() => act("revoice")} title="Keep the conversation, synthesize the audio again">Re-voice</Button>}
              {provided ? (
                <Button variant="secondary" onClick={() => act("reannotate")} title="Have the LLM write the ground truth (field values, outside info, clinical terms); keeps the transcript and audio">
                  {data.expected.length ? "Re-annotate" : "Annotate ground truth"}
                </Button>
              ) : (
                <Button variant="secondary" onClick={() => act("regenerate")}>Regenerate</Button>
              )}
              {data.sampleId && <Link href={`/runs/new?dataset=${data.datasetId._id}`}><Button>Run STT on dataset</Button></Link>}
              {data.status === "completed" && <a href={`/api/scenarios/${id}?format=fixture`}><Button variant="secondary" title="Portable JSON: form, transcript, ground truth, clinical terms">Fixture JSON</Button></a>}
              <Button variant="danger" onClick={remove}>{data.params.linked ? "Unlink" : "Delete"}</Button>
            </>
          )
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Badge tone={data.status === "completed" ? "completed" : data.status === "failed" ? "failed" : "running"}>{data.status}</Badge>
        {data.active && <span className="text-sm text-zinc-500">working…</span>}
        {data.sampleId && <audio controls preload="none" src={`/api/samples/${data.sampleId}/audio`} className="h-8 w-96" />}
        {data.durationSec > 0 && <span className="text-sm text-zinc-500">{fmt.dur(data.durationSec)}</span>}
      </div>
      <ErrorNote error={actionError || data.error} />
      {data.warnings.length > 0 && (
        <div className="my-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          <b>Check the ground truth:</b>
          <ul className="ml-5 list-disc">{data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title={`Conversation (${data.turns.length} turns)`} actions={speakerNo.size > 0 && <span className="text-xs font-normal text-zinc-500">{[...speakerNo].map(([k, n]) => `S${n + 1}: ${data.turns.find((t) => t.speaker.trim().toLowerCase() === k)?.speaker}`).join(" · ")}</span>}>
          {!data.turns.length ? (
            <p className="text-sm text-zinc-500">Not generated yet.</p>
          ) : (
            <div className="max-h-[48rem] space-y-2 overflow-auto pr-2 text-sm">
              {data.turns.map((t, i) => (
                <p key={i}>
                  <span className={cx("mr-2 text-xs font-semibold uppercase", SPEAKER_TONES[(speakerNo.get(t.speaker.trim().toLowerCase()) ?? 0) % SPEAKER_TONES.length])} title={`Speaker ${(speakerNo.get(t.speaker.trim().toLowerCase()) ?? 0) + 1}`}>
                    {t.speaker}
                  </span>
                  {t.text}
                </p>
              ))}
            </div>
          )}
        </Card>

        <div className="space-y-6">
          <Card
            title={data.expected.length ? `Ground truth: ${filled.length} filled · ${unfilled.length} unfilled` : "Ground truth: none"}
            actions={
              !data.active && fields.length > 0 && (editing == null ? (
                <Button variant="ghost" onClick={() => setEditing(JSON.stringify(Object.fromEntries(fields.map((f) => [f.key, exp.get(f.key)?.value ?? null])), null, 2))}>Edit ground truth</Button>
              ) : (
                <>
                  <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                  <Button onClick={saveValues}>Save</Button>
                </>
              ))
            }
          >
            {editing != null && (
              <div className="mb-3 space-y-1">
                <Textarea rows={16} value={editing} onChange={(e) => setEditing(e.target.value)} spellCheck={false} />
                <p className="text-xs text-zinc-500">
                  Field ID → expected value. <code>null</code> = the conversation doesn&apos;t say it (must stay empty); lists as <code>[&quot;a&quot;, &quot;b&quot;]</code>. Option fields take the option value. After saving, click <b>Redo form fill</b> on runs that used this scenario so they&apos;re scored against the new ground truth.
                </p>
              </div>
            )}
            {!data.expected.length && editing == null ? (
              <p className="text-sm text-zinc-500">
                None: this transcript was turned into audio only. Runs with Form fill score each STT transcript against the form fill of this reference transcript. Click <b>Annotate ground truth</b> (LLM) or <b>Edit ground truth</b> (by hand) to score extraction accuracy as well.
              </p>
            ) : (
            <div className="max-h-[30rem] overflow-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-white dark:bg-zinc-900">
                  <tr><th className={thCls}>Field</th><th className={thCls}>Expected value</th></tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                  {filled.map((f) => {
                    const e = exp.get(f.key)!;
                    return (
                      <tr key={f.key}>
                        <td className={cx(tdCls, "w-44")}><div className="font-medium">{f.label}</div><div className="font-mono text-zinc-400">{f.key}</div></td>
                        <td className={tdCls}>
                          <div>{show(e.value)}</div>
                          {e.evidence.length > 0 && <div className="mt-0.5 italic text-zinc-500">“{e.evidence.join("” · “")}”</div>}
                        </td>
                      </tr>
                    );
                  })}
                  {unfilled.map((f) => (
                    <tr key={f.key} className="text-zinc-400">
                      <td className={tdCls}><div>{f.label}</div><div className="font-mono">{f.key}</div></td>
                      <td className={tdCls}>not in the conversation (should stay empty)</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            )}
          </Card>
          <Card title={`Information outside the form (${data.extras.length})`}>
            {!data.extras.length ? <p className="text-sm text-zinc-500">None.</p> : (
              <ul className="space-y-1 text-sm">
                {data.extras.map((x, i) => <li key={i}><span className="mr-2 rounded bg-zinc-100 px-1.5 py-0.5 text-xs dark:bg-zinc-800">{x.category}</span>{x.text}</li>)}
              </ul>
            )}
          </Card>
          <Card title={`Clinical terms for CTER (${data.findings.length})`}>
            {!data.findings.length ? <p className="text-sm text-zinc-500">None.</p> : <FindingChips findings={data.findings} reference={data.reference} />}
          </Card>
        </div>
      </div>
    </>
  );
}
