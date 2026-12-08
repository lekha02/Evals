"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Button, Card, ErrorNote, Field, Input, PageHeader, Select, api, fmt, jsonInit, useApi } from "@/components/ui";

type Dataset = { _id: string; name: string; sampleCount: number; totalDurationSec: number };
type Model = { _id: string; name: string; provider: string; modelId: string; apiKeyEnv: string; apiKeySet: boolean };

export default function NewRunPage() {
  return (
    <Suspense>
      <NewRunForm />
    </Suspense>
  );
}

function NewRunForm() {
  const router = useRouter();
  const search = useSearchParams();
  const datasets = useApi<Dataset[]>("/api/datasets");
  const models = useApi<Model[]>("/api/models");
  const [datasetId, setDatasetId] = useState(search.get("dataset") ?? "");
  const [modelIds, setModelIds] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [concurrency, setConcurrency] = useState(2);
  const [judge, setJudge] = useState(false);
  const [formFill, setFormFill] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const toggle = (id: string) => setModelIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  const ds = datasets.data?.find((d) => d._id === datasetId);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const run = await api<{ _id: string }>(
        "/api/runs",
        jsonInit("POST", { datasetId, modelIds, name, concurrency, judge, formFill })
      );
      router.push(`/runs/${run._id}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="New evaluation run" sub="Every selected model transcribes every sample in the dataset." />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="1. Dataset">
          {!datasets.data?.length ? (
            <p className="text-sm text-zinc-500">No datasets. <Link className="text-indigo-600 underline" href="/datasets/new">Create one</Link>.</p>
          ) : (
            <Select value={datasetId} onChange={(e) => setDatasetId(e.target.value)}>
              <option value="">Select a dataset…</option>
              {datasets.data.map((d) => (
                <option key={d._id} value={d._id}>{d.name} ({d.sampleCount} samples, {fmt.dur(d.totalDurationSec)})</option>
              ))}
            </Select>
          )}
        </Card>
        <Card title="2. Models" actions={models.data?.length ? <Button variant="ghost" onClick={() => setModelIds(modelIds.length ? [] : models.data!.map((m) => m._id))}>{modelIds.length ? "None" : "All"}</Button> : null}>
          {!models.data?.length ? (
            <p className="text-sm text-zinc-500">No models. <Link className="text-indigo-600 underline" href="/models">Add some</Link>.</p>
          ) : (
            <div className="space-y-1.5">
              {models.data.map((m) => (
                <label key={m._id} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800">
                  <input type="checkbox" checked={modelIds.includes(m._id)} onChange={() => toggle(m._id)} />
                  <span className="font-medium">{m.name}</span>
                  <span className="font-mono text-xs text-zinc-500">{m.provider} · {m.modelId}</span>
                  {!m.apiKeySet && <span className="text-xs text-amber-600">({m.apiKeyEnv ? `${m.apiKeyEnv} not set` : "no API key"})</span>}
                </label>
              ))}
            </div>
          )}
        </Card>
        <Card title="3. Settings" className="lg:col-span-2">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Run name (optional)">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={ds ? `${ds.name} — <date>` : ""} />
            </Field>
            <Field label="Parallel requests" hint="Higher is faster but can hit rate limits and inflate latency (RTFx).">
              <Input type="number" min={1} max={16} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} />
            </Field>
          </div>
          <label className="mt-4 flex cursor-pointer items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={judge} onChange={(e) => setJudge(e.target.checked)} />
            <span>
              <span className="font-medium">LLM judge</span>
              <span className="block text-xs text-zinc-500">
                After WER scoring, an OpenAI model (JUDGE_MODEL, uses OPENAI_API_KEY) reviews every word error, labels it not-an-error / minor / major / critical and gives a meaning score. One API call per transcript that has errors.
              </span>
            </span>
          </label>
          <label className="mt-3 flex cursor-pointer items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={formFill} onChange={(e) => setFormFill(e.target.checked)} />
            <span>
              <span className="font-medium">Form fill</span>
              <span className="block text-xs text-zinc-500">
                For samples made on the Scenarios page, after transcription: an OpenAI model (FORMFILL_MODEL) fills the scenario&apos;s form once from each model&apos;s transcript. Every field is scored against the expected values (for audio-only scenarios without them, against a fill of the reference transcript): filled, unfilled, info outside the form. Up to 2 API calls per fill.
              </span>
            </span>
          </label>
          {ds && modelIds.length > 0 && (
            <p className="mt-4 text-sm text-zinc-600 dark:text-zinc-400">
              {modelIds.length} model(s) × {ds.sampleCount} samples = <b>{modelIds.length * ds.sampleCount}</b> transcriptions ({fmt.dur(ds.totalDurationSec * modelIds.length)} of audio).
            </p>
          )}
          <div className="mt-4 space-y-3">
            <ErrorNote error={error} />
            <Button onClick={start} disabled={busy || !datasetId || !modelIds.length}>Start run</Button>
          </div>
        </Card>
      </div>
    </>
  );
}
