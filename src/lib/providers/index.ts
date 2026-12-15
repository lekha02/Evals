import { isEnvName } from "../envName";
import type { Provider } from "../schemas";
import { augnito } from "./augnito";

export type ModelConfig = {
  provider: Provider | string;
  modelId?: string | null;
  baseUrl?: string | null;
  apiKeyEnv?: string | null;
  language?: string | null;
  prompt?: string | null;
  options?: Record<string, unknown> | null;
};

export type AudioInput = { data: Buffer; filename: string; mimeType: string };
/** timings: optional per-phase breakdown (ms) of the call, shown next to latency in run results. */
export type Transcription = { text: string; raw?: unknown; timings?: Record<string, number> };

const TIMEOUT_MS = Number(process.env.ASR_TIMEOUT_MS || 10 * 60_000);

function apiKey(m: ModelConfig, required = true) {
  const name = m.apiKeyEnv?.trim();
  const key = name ? process.env[name] : undefined;
  if (name && !isEnvName(name)) {
    throw new Error(
      'This model\'s "API key env var" field contains something that is not an env var name (was the key pasted there?). Edit the model and enter the variable name, e.g. ELEVENLABS_API_KEY.'
    );
  }
  if (required && !key) {
    throw new Error(
      name
        ? `Env var ${name} is not set. Add ${name}=<your key> to .env and restart the server.`
        : "No API key env var set for this model. Edit the model and enter the env var name, e.g. ELEVENLABS_API_KEY."
    );
  }
  return key || "";
}

function opts(m: ModelConfig): Record<string, unknown> {
  return (m.options && typeof m.options === "object" ? m.options : {}) as Record<string, unknown>;
}

function trimSlash(s: string) {
  return s.replace(/\/+$/, "");
}

async function call(url: string, init: RequestInit) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 500)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function audioBlob(a: AudioInput) {
  return new Blob([new Uint8Array(a.data)], { type: a.mimeType });
}

function getPath(obj: unknown, path: string): unknown {
  return path
    .split(".")
    .filter(Boolean)
    .reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), obj);
}

function appendOptions(form: FormData, o: Record<string, unknown>) {
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
}

/** OpenAI /audio/transcriptions — also Groq, local faster-whisper/speaches servers, scripts/local_asr. */
async function openaiCompatible(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  const base = trimSlash(m.baseUrl || "https://api.openai.com/v1");
  const form = new FormData();
  form.append("file", audioBlob(a), a.filename);
  form.append("model", m.modelId || "whisper-1");
  if (m.language) form.append("language", m.language);
  if (m.prompt) form.append("prompt", m.prompt);
  appendOptions(form, opts(m));
  const key = apiKey(m, false);
  const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
  let raw = await call(`${base}/audio/transcriptions`, { method: "POST", headers, body: form });
  // Some servers (e.g. Omi, for longer audio) answer with an async job instead of the transcript: poll it.
  if (raw && typeof raw === "object" && raw.object === "transcription.job" && raw.poll_url) raw = await pollJob(raw, headers);
  if (typeof raw === "string") return { text: raw, raw };
  if (typeof raw?.text !== "string") {
    // Don't silently score an empty transcript as 100% WER: show what came back instead.
    throw new Error(`No "text" in the transcription response: ${JSON.stringify(raw).slice(0, 400)}`);
  }
  return { text: raw.text, raw };
}

/** Poll an async transcription job (object "transcription.job") until it finishes; returns the result JSON. */
async function pollJob(job: { id?: string; poll_url: string }, headers: Record<string, string>) {
  const deadline = Date.now() + TIMEOUT_MS;
  let delay = 1000;
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, delay));
    delay = Math.min(delay * 1.5, 5000);
    const j = await call(job.poll_url, { headers });
    const status = String(j?.status ?? "");
    if (status === "succeeded" || status === "completed") {
      if (typeof j.text === "string") return j;
      const url = j.result?.download_url;
      if (!url) throw new Error(`Transcription job ${job.id ?? ""} finished without a result: ${JSON.stringify(j).slice(0, 400)}`);
      const out = await call(url, { headers });
      return out && typeof out === "object" ? { ...out, job_id: j.id } : out;
    }
    if (["failed", "error", "cancelled", "canceled", "expired"].includes(status)) {
      throw new Error(`Transcription job ${job.id ?? ""} ${status}: ${JSON.stringify(j.error ?? j).slice(0, 400)}`);
    }
  }
  throw new Error(`Transcription job ${job.id ?? ""} timed out`);
}

/** Azure OpenAI: baseUrl = https://<resource>.openai.azure.com, modelId = deployment name. */
async function azureOpenai(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  if (!m.baseUrl) throw new Error("Azure OpenAI needs baseUrl (https://<resource>.openai.azure.com)");
  const o = { ...opts(m) };
  const apiVersion = String(o.apiVersion || "2024-06-01");
  delete o.apiVersion;
  const form = new FormData();
  form.append("file", audioBlob(a), a.filename);
  if (m.language) form.append("language", m.language);
  if (m.prompt) form.append("prompt", m.prompt);
  appendOptions(form, o);
  const url = `${trimSlash(m.baseUrl)}/openai/deployments/${encodeURIComponent(
    m.modelId || ""
  )}/audio/transcriptions?api-version=${apiVersion}`;
  const raw = await call(url, { method: "POST", headers: { "api-key": apiKey(m) }, body: form });
  return { text: typeof raw === "string" ? raw : raw.text ?? "", raw };
}

async function deepgram(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  const q = new URLSearchParams({ model: m.modelId || "nova-3", smart_format: "true" });
  if (m.language) q.set("language", m.language);
  for (const [k, v] of Object.entries(opts(m))) q.set(k, String(v));
  const raw = await call(`${trimSlash(m.baseUrl || "https://api.deepgram.com")}/v1/listen?${q}`, {
    method: "POST",
    headers: { Authorization: `Token ${apiKey(m)}`, "Content-Type": a.mimeType },
    body: new Uint8Array(a.data),
  });
  return { text: raw?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "", raw };
}

async function assemblyai(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  const base = trimSlash(m.baseUrl || "https://api.assemblyai.com");
  const key = apiKey(m);
  const up = await call(`${base}/v2/upload`, {
    method: "POST",
    headers: { authorization: key, "Content-Type": "application/octet-stream" },
    body: new Uint8Array(a.data),
  });
  const body: Record<string, unknown> = { audio_url: up.upload_url, ...opts(m) };
  if (m.modelId) body.speech_model = m.modelId;
  if (m.language) body.language_code = m.language;
  const job = await call(`${base}/v2/transcript`, {
    method: "POST",
    headers: { authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const r = await call(`${base}/v2/transcript/${job.id}`, { headers: { authorization: key } });
    if (r.status === "completed") return { text: r.text ?? "", raw: { id: r.id, status: r.status } };
    if (r.status === "error") throw new Error(`AssemblyAI: ${r.error}`);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("AssemblyAI: timed out waiting for transcript");
}

async function elevenlabs(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  const form = new FormData();
  form.append("file", audioBlob(a), a.filename);
  form.append("model_id", m.modelId || "scribe_v1");
  if (m.language) form.append("language_code", m.language);
  appendOptions(form, opts(m));
  const raw = await call(`${trimSlash(m.baseUrl || "https://api.elevenlabs.io")}/v1/speech-to-text`, {
    method: "POST",
    headers: { "xi-api-key": apiKey(m) },
    body: form,
  });
  return { text: raw.text ?? "", raw: { language_code: raw.language_code } };
}

async function gemini(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  const model = m.modelId || "gemini-2.5-flash";
  const base = trimSlash(m.baseUrl || "https://generativelanguage.googleapis.com/v1beta");
  const instruction =
    m.prompt ||
    "Transcribe this audio verbatim. Output only the transcript text, with no commentary, labels or timestamps.";
  const raw = await call(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey(m) },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: instruction },
            { inline_data: { mime_type: a.mimeType, data: a.data.toString("base64") } },
          ],
        },
      ],
      generationConfig: { temperature: 0, ...opts(m) },
    }),
  });
  const text = (raw?.candidates?.[0]?.content?.parts ?? [])
    .map((p: { text?: string }) => p.text ?? "")
    .join("")
    .trim();
  return { text, raw: { usageMetadata: raw?.usageMetadata } };
}

/** HF Inference Providers (router) or a dedicated HF Inference Endpoint (set baseUrl). */
async function huggingface(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  const url =
    m.baseUrl ||
    `https://router.huggingface.co/hf-inference/models/${m.modelId || "openai/whisper-large-v3"}`;
  const raw = await call(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey(m)}`, "Content-Type": a.mimeType },
    body: new Uint8Array(a.data),
  });
  const text = Array.isArray(raw) ? raw[0]?.text : raw?.text;
  return { text: text ?? "", raw };
}

/**
 * Any HTTP endpoint. options:
 *   fileField (default "file"), responsePath (default "text"),
 *   authHeader (default "Authorization"), authScheme (default "Bearer"),
 *   rawBody (true = send audio bytes as the body instead of multipart),
 *   fields: { ...extra multipart fields }
 */
async function customHttp(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  if (!m.baseUrl) throw new Error("Custom HTTP model needs baseUrl");
  const o = opts(m);
  const headers: Record<string, string> = {};
  const key = apiKey(m, false);
  if (key) {
    const scheme = o.authScheme === undefined ? "Bearer" : String(o.authScheme);
    headers[String(o.authHeader || "Authorization")] = scheme ? `${scheme} ${key}` : key;
  }
  let body: BodyInit;
  if (o.rawBody) {
    headers["Content-Type"] = a.mimeType;
    body = new Uint8Array(a.data);
  } else {
    const form = new FormData();
    form.append(String(o.fileField || "file"), audioBlob(a), a.filename);
    if (m.modelId) form.append("model", m.modelId);
    if (m.language) form.append("language", m.language);
    if (o.fields && typeof o.fields === "object") appendOptions(form, o.fields as Record<string, unknown>);
    body = form;
  }
  const raw = await call(m.baseUrl, { method: "POST", headers, body });
  const responsePath = String(o.responsePath || "text");
  const text = typeof raw === "string" ? raw : getPath(raw, responsePath);
  if (typeof text !== "string" && typeof text !== "number") {
    // Don't silently score an empty transcript as 100% WER: show what came back instead.
    throw new Error(
      `No transcript at responsePath "${responsePath}" in the response. Check Base URL and options.responsePath. Response: ${JSON.stringify(raw).slice(0, 400)}`
    );
  }
  return { text: String(text), raw };
}

const ADAPTERS: Record<string, (m: ModelConfig, a: AudioInput) => Promise<Transcription>> = {
  "openai-compatible": openaiCompatible,
  "azure-openai": azureOpenai,
  deepgram,
  assemblyai,
  elevenlabs,
  gemini,
  huggingface,
  "custom-http": customHttp,
  augnito,
};

export async function transcribe(m: ModelConfig, audio: AudioInput): Promise<Transcription> {
  const fn = ADAPTERS[m.provider];
  if (!fn) throw new Error(`Unknown provider: ${m.provider}`);
  return fn(m, audio);
}
