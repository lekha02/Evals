"use client";

import { useState } from "react";
import {
  Badge,
  Button,
  Card,
  ErrorNote,
  Field,
  Input,
  PageHeader,
  Select,
  Textarea,
  api,
  jsonInit,
  tdCls,
  thCls,
  useApi,
} from "@/components/ui";

type AsrModel = {
  _id: string;
  name: string;
  provider: string;
  modelId: string;
  baseUrl: string;
  apiKeyEnv: string;
  language: string;
  prompt: string;
  options: Record<string, unknown>;
  notes: string;
  apiKeySet?: boolean;
  apiKeyEnvInvalid?: boolean;
};

const PRESETS: Record<string, { label: string; modelId: string; baseUrl: string; apiKeyEnv: string; hint: string }> = {
  "openai-compatible": {
    label: "OpenAI / OpenAI-compatible (Groq, local server)",
    modelId: "gpt-4o-transcribe",
    baseUrl: "",
    apiKeyEnv: "OPENAI_API_KEY",
    hint: "Default base URL is https://api.openai.com/v1. Groq: https://api.groq.com/openai/v1 (whisper-large-v3). Local HF server: http://localhost:8001/v1 with a HF model id and no key.",
  },
  "azure-openai": {
    label: "Azure OpenAI",
    modelId: "",
    baseUrl: "https://<resource>.openai.azure.com",
    apiKeyEnv: "AZURE_OPENAI_API_KEY",
    hint: "Model ID = your deployment name. Set options {\"apiVersion\": \"2024-06-01\"} to override API version.",
  },
  deepgram: { label: "Deepgram", modelId: "nova-3", baseUrl: "", apiKeyEnv: "DEEPGRAM_API_KEY", hint: "Options are sent as query params, e.g. {\"punctuate\": true}." },
  assemblyai: { label: "AssemblyAI", modelId: "universal", baseUrl: "", apiKeyEnv: "ASSEMBLYAI_API_KEY", hint: "Async API (upload → poll). Latency includes queueing, so RTFx is pessimistic." },
  elevenlabs: { label: "ElevenLabs Scribe", modelId: "scribe_v1", baseUrl: "", apiKeyEnv: "ELEVENLABS_API_KEY", hint: "" },
  gemini: { label: "Google Gemini", modelId: "gemini-2.5-flash", baseUrl: "", apiKeyEnv: "GEMINI_API_KEY", hint: "Uses the prompt field as the transcription instruction." },
  huggingface: {
    label: "Hugging Face Inference",
    modelId: "openai/whisper-large-v3",
    baseUrl: "",
    apiKeyEnv: "HF_TOKEN",
    hint: "Uses HF Inference Providers. For a dedicated Inference Endpoint, put its URL in Base URL.",
  },
  augnito: {
    label: "Augnito Ambient",
    modelId: "",
    baseUrl: "in-apis-ambient.augnito.ai",
    apiKeyEnv: "AUGNITO_ACCESS_KEY",
    hint: "Base URL = Augnito server host. Also set AUGNITO_SUBSCRIPTION_CODE and AUGNITO_USER_TAG in .env. Options: {\"noteParams\":{\"Region\":1,\"NoteType\":1,\"Gender\":0,\"Speciality\":<ConfigID>,\"VisitType\":<ConfigID>},\"waitSec\":300,\"pollMs\":1000,\"output\":\"transcript\"}. Non-WAV files need ffmpeg installed. Augnito always generates a clinical note and only returns the transcript after it, so latency includes note generation. Each sample's \"asr\" time is when speech recognition finished; hover for the full breakdown.",
  },
  "custom-http": {
    label: "Custom HTTP endpoint",
    modelId: "",
    baseUrl: "http://localhost:9000/transcribe",
    apiKeyEnv: "",
    hint: "Options: {\"fileField\":\"file\",\"responsePath\":\"text\",\"rawBody\":false,\"authHeader\":\"Authorization\",\"authScheme\":\"Bearer\",\"fields\":{}}",
  },
};

const EMPTY = { name: "", provider: "openai-compatible", modelId: "", baseUrl: "", apiKeyEnv: "", language: "", prompt: "", options: "", notes: "" };

export default function ModelsPage() {
  const { data, error, reload } = useApi<AsrModel[]>("/api/models");
  const [form, setForm] = useState({ ...EMPTY, ...presetFields("openai-compatible") });
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testing, setTesting] = useState<Record<string, string>>({});

  function presetFields(p: string) {
    const pr = PRESETS[p];
    return { modelId: pr.modelId, baseUrl: pr.baseUrl, apiKeyEnv: pr.apiKeyEnv };
  }
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setFormError(null);
    try {
      await api(editing ? `/api/models/${editing}` : "/api/models", jsonInit(editing ? "PUT" : "POST", form));
      setForm({ ...EMPTY, ...presetFields("openai-compatible") });
      setEditing(null);
      reload();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function edit(m: AsrModel) {
    setEditing(m._id);
    setForm({
      name: m.name,
      provider: m.provider,
      modelId: m.modelId,
      baseUrl: m.baseUrl,
      apiKeyEnv: m.apiKeyEnv,
      language: m.language,
      prompt: m.prompt,
      notes: m.notes,
      options: m.options && Object.keys(m.options).length ? JSON.stringify(m.options, null, 2) : "",
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function remove(m: AsrModel) {
    if (!confirm(`Delete model "${m.name}"?`)) return;
    await api(`/api/models/${m._id}`, { method: "DELETE" });
    reload();
  }

  async function test(m: AsrModel, file: File) {
    setTesting((t) => ({ ...t, [m._id]: "Transcribing…" }));
    const fd = new FormData();
    fd.append("file", file);
    try {
      const r = await api<{ text: string; latencyMs: number }>(`/api/models/${m._id}/test`, { method: "POST", body: fd });
      setTesting((t) => ({ ...t, [m._id]: `✅ ${Math.round(r.latencyMs)} ms — ${r.text}` }));
    } catch (e) {
      setTesting((t) => ({ ...t, [m._id]: `❌ ${(e as Error).message}` }));
    }
  }

  const preset = PRESETS[form.provider];

  return (
    <>
      <PageHeader title="Models" sub="Speech-to-text models to evaluate. API keys stay in .env — each model only stores the env var name." />
      <div className="grid gap-6 lg:grid-cols-[400px_1fr]">
        <Card title={editing ? "Edit model" : "Add model"}>
          <form onSubmit={save} className="space-y-3">
            <Field label="Display name">
              <Input required value={form.name} onChange={set("name")} placeholder="e.g. Whisper large-v3 (Groq)" />
            </Field>
            <Field label="Provider" hint={preset?.hint}>
              <Select
                value={form.provider}
                onChange={(e) => setForm({ ...form, provider: e.target.value, ...(editing ? {} : presetFields(e.target.value)) })}
              >
                {Object.entries(PRESETS).map(([k, v]) => (
                  <option key={k} value={k}>{v.label}</option>
                ))}
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Model ID">
                <Input value={form.modelId} onChange={set("modelId")} />
              </Field>
              <Field label="API key env var">
                <Input value={form.apiKeyEnv} onChange={set("apiKeyEnv")} placeholder="ELEVENLABS_API_KEY" />
              </Field>
            </div>
            {form.apiKeyEnv && !/^[A-Z_][A-Z0-9_]*$/.test(form.apiKeyEnv) ? (
              <p className="text-xs text-red-600">Enter the variable NAME from .env (e.g. ELEVENLABS_API_KEY), not the key itself.</p>
            ) : (
              <p className="text-xs text-zinc-500">
                Put the key in <code>.env</code> as <code>NAME=your-key</code>, restart the server, and enter <code>NAME</code> here. Leave empty for local servers that need no key.
              </p>
            )}
            <Field label="Base URL (optional)">
              <Input value={form.baseUrl} onChange={set("baseUrl")} placeholder="provider default" />
            </Field>
            <Field label="Language (optional)">
              <Input value={form.language} onChange={set("language")} placeholder="en" />
            </Field>
            <Field label="Prompt (optional)">
              <Textarea rows={2} value={form.prompt} onChange={set("prompt")} />
            </Field>
            <Field label="Extra options (JSON, optional)">
              <Textarea rows={3} value={form.options} onChange={set("options")} placeholder='{"temperature": 0}' />
            </Field>
            <ErrorNote error={formError} />
            <div className="flex gap-2">
              <Button type="submit" disabled={saving}>{editing ? "Save changes" : "Add model"}</Button>
              {editing && (
                <Button type="button" variant="secondary" onClick={() => { setEditing(null); setForm({ ...EMPTY, ...presetFields("openai-compatible") }); }}>
                  Cancel
                </Button>
              )}
            </div>
          </form>
        </Card>

        <Card title={`Registered models (${data?.length ?? 0})`}>
          <ErrorNote error={error} />
          {!data?.length ? (
            <p className="text-sm text-zinc-500">No models yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className={thCls}>Name</th>
                  <th className={thCls}>Provider / model</th>
                  <th className={thCls}>Key</th>
                  <th className={thCls}></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {data.map((m) => (
                  <tr key={m._id}>
                    <td className={tdCls}>
                      <div className="font-medium">{m.name}</div>
                      {testing[m._id] && <div className="mt-1 max-w-md text-xs text-zinc-500">{testing[m._id]}</div>}
                    </td>
                    <td className={tdCls}>
                      <div>{PRESETS[m.provider]?.label ?? m.provider}</div>
                      <div className="font-mono text-xs text-zinc-500">{m.modelId || "—"}</div>
                    </td>
                    <td className={tdCls}>
                      {m.apiKeyEnvInvalid ? (
                        <Badge tone="failed">invalid — edit model</Badge>
                      ) : m.apiKeyEnv ? (
                        <Badge tone={m.apiKeySet ? "completed" : "failed"}>{m.apiKeyEnv}{m.apiKeySet ? "" : " missing"}</Badge>
                      ) : (
                        <span className="text-xs text-zinc-500">none</span>
                      )}
                    </td>
                    <td className={`${tdCls} whitespace-nowrap text-right`}>
                      <label className="cursor-pointer rounded-md px-2 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800">
                        Test
                        <input type="file" accept="audio/*" className="hidden" onChange={(e) => e.target.files?.[0] && test(m, e.target.files[0])} />
                      </label>
                      <Button variant="ghost" onClick={() => edit(m)}>Edit</Button>
                      <Button variant="danger" onClick={() => remove(m)}>Delete</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </>
  );
}
