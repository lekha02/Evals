/**
 * Text-to-speech for generated conversations. Providers (picked per batch on the Scenarios page):
 *
 *   elevenlabs       ElevenLabs (voice IDs from your voice library)
 *   fish-openrouter  Fish Audio Drama 3 through OpenRouter (/api/v1/audio/speech, model fish-audio/drama-3)
 *   azure            Azure AI Speech (REST, SSML; neural / HD voices such as en-US-Ava:DragonHDLatestNeural)
 *
 * Voices are numbered: Speaker 1 = the first person who talks in the conversation, Speaker 2 = the
 * second, and so on (by first appearance of each speaker label). With more speakers than voices, the
 * voices are reused in turn.
 *
 * Each turn is synthesized with its speaker's voice and converted to 16 kHz mono 16-bit PCM, then all
 * turns are joined into one WAV with a short pause between them. 16 kHz WAV is what most ASR models use
 * internally, keeps 10 minutes at ~19 MB (under the 25 MB upload limit of OpenAI/Groq), and is accepted
 * by Augnito without ffmpeg.
 *
 * Env: TTS_PROVIDER (default provider in the UI; elevenlabs if not set)
 *      ElevenLabs: ELEVENLABS_API_KEY (or ELEVENLABS_TTS_API_KEY), ELEVENLABS_TTS_MODEL,
 *        ELEVENLABS_BASE_URL (data-residency keys; auto-detected when not set), ELEVENLABS_VOICE_IDS
 *      OpenRouter: OPENROUTER_API_KEY, OPENROUTER_TTS_MODEL (fish-audio/drama-3), OPENROUTER_BASE_URL,
 *        OPENROUTER_TTS_PCM_SAMPLE_RATE (only used if raw PCM comes back without a rate; default 44100)
 *        FISH_AUDIO_VOICE_IDS: Fish voice model IDs for Speaker 1, 2, …
 *      Azure: AZURE_SPEECH_KEY, and AZURE_SPEECH_ENDPOINT (e.g. https://<name>.cognitiveservices.azure.com/)
 *        or AZURE_SPEECH_REGION (e.g. eastus2); AZURE_SPEECH_VOICES (comma-separated voice names)
 */
import { pool } from "./pool";

export const SAMPLE_RATE = 16000;

export type Turn = { speaker: string; text: string };
/** Voice IDs by speaker number: [Speaker 1, Speaker 2, …]. */
export type Voices = string[];

export const TTS_PROVIDERS = {
  elevenlabs: "ElevenLabs",
  "fish-openrouter": "Fish Audio Drama 3 (OpenRouter)",
  azure: "Azure AI Speech",
} as const;
export type TtsProvider = keyof typeof TTS_PROVIDERS;
export const isTtsProvider = (v: unknown): v is TtsProvider => typeof v === "string" && v in TTS_PROVIDERS;
export const defaultTtsProvider = (): TtsProvider => (isTtsProvider(process.env.TTS_PROVIDER) ? process.env.TTS_PROVIDER : "elevenlabs");

// ElevenLabs default library voices (override in .env or per batch).
export const DEFAULT_VOICES: Voices = [
  "JBFqnCBsd6RMkjVDRZzb", // George (male)
  "EXAVITQu4vr4xnSDxMaL", // Sarah (female)
  "Xb7hH8MSUJpSbSDYk0k2", // Alice (female)
  "IKne3meq5aSn9XLyUdCD", // Charlie (male)
];
// Fish Audio public voices from the Drama 3 docs.
const FISH_VOICES: Voices = [
  "bf322df2096a46f18c579d0baa36f41d", // Adrian (male)
  "c70cfb98867a4bfb9ae20d2401257b92", // Delia (female)
  "f3a2b90078d54a65af4b95f63bc7798e", // Sheila (female)
];
const AZURE_VOICES: Voices = [
  "en-US-Andrew:DragonHDLatestNeural",
  "en-US-Ava:DragonHDLatestNeural",
  "en-US-Emma:DragonHDLatestNeural",
  "en-US-Brian:DragonHDLatestNeural",
];
export const MAX_VOICES = 8;
// ElevenLabs/Fish IDs are alphanumeric; Azure voice names look like en-US-Ava:DragonHDLatestNeural.
const VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{1,99}$/;

/** A voice list from an array, a comma list, or the older { doctor, patient, nurse, other } object. */
export function toVoiceList(v: unknown): Voices {
  const raw = Array.isArray(v)
    ? v
    : typeof v === "string"
      ? v.split(",")
      : v && typeof v === "object"
        ? ["doctor", "patient", "nurse", "other"].map((k) => (v as Record<string, unknown>)[k])
        : [];
  return raw.map((x) => String(x ?? "").trim()).filter((x) => VOICE_ID_RE.test(x)).slice(0, MAX_VOICES);
}

/** Default model and voices for a provider. Azure has no model choice (the voice name decides). */
export function ttsDefaults(provider: TtsProvider = defaultTtsProvider()) {
  const e = process.env;
  const voices = (envList: string | undefined, fallback: Voices) => {
    const l = toVoiceList(envList ?? "");
    return l.length ? l : fallback;
  };
  switch (provider) {
    case "fish-openrouter":
      return { provider, model: e.OPENROUTER_TTS_MODEL || "fish-audio/drama-3", voices: voices(e.FISH_AUDIO_VOICE_IDS, FISH_VOICES) };
    case "azure":
      return { provider, model: "", voices: voices(e.AZURE_SPEECH_VOICES, AZURE_VOICES) };
    default:
      return { provider: "elevenlabs" as const, model: e.ELEVENLABS_TTS_MODEL || "eleven_multilingual_v2", voices: voices(e.ELEVENLABS_VOICE_IDS, DEFAULT_VOICES) };
  }
}

/** What to show/store as "TTS model" for a scenario. */
export function ttsLabel(provider: TtsProvider, model: string) {
  if (provider === "fish-openrouter") return `${model} (OpenRouter)`;
  if (provider === "azure") return "Azure AI Speech";
  return model;
}

/** Speaker labels in order of first appearance → speaker number (0-based). */
export function speakerOrder(turns: { speaker: string }[]) {
  const order = new Map<string, number>();
  for (const t of turns) {
    const k = t.speaker.trim().toLowerCase();
    if (!order.has(k)) order.set(k, order.size);
  }
  return order;
}

/** Which voice each speaker gets: [{ label, speaker: 1-based number, voiceId }]. */
export function speakerVoices(turns: { speaker: string }[], voices: Voices) {
  const v = voices.length ? voices : DEFAULT_VOICES;
  const labels = new Map<string, string>();
  for (const t of turns) if (!labels.has(t.speaker.trim().toLowerCase())) labels.set(t.speaker.trim().toLowerCase(), t.speaker.trim());
  return [...speakerOrder(turns)].map(([k, i]) => ({ label: labels.get(k) ?? k, speaker: i + 1, voiceId: v[i % v.length] }));
}

const key = () => process.env.ELEVENLABS_TTS_API_KEY || process.env.ELEVENLABS_API_KEY || "";

// Keys created on a data-residency stack only work on that stack's API host.
const RESIDENCY_BASES = "https://api.in.residency.elevenlabs.io";
const configuredBase = () => (process.env.ELEVENLABS_TTS_BASE_URL || process.env.ELEVENLABS_BASE_URL || "").replace(/\/+$/, "");
const g = globalThis as unknown as { __elevenBase?: string };
const isResidencyError = (status: number, body: string) => status === 401 && /data residency/i.test(body);

async function post(base: string, voiceId: string, body: Record<string, unknown>) {
  return fetch(`${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_${SAMPLE_RATE}`, {
    method: "POST",
    headers: { "xi-api-key": key(), "Content-Type": "application/json", Accept: "audio/pcm" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
}

/**
 * The API host for this key: ELEVENLABS_BASE_URL if set; otherwise global, and if ElevenLabs says the key
 * belongs to a data-residency stack, the residency host that accepts it (remembered for the process).
 */
async function sendTts(voiceId: string, body: Record<string, unknown>): Promise<Response> {
  const base = configuredBase() || g.__elevenBase || RESIDENCY_BASES;
  const res = await post(base, voiceId, body);
  if (configuredBase() || g.__elevenBase || res.ok) return res;
  const text = await res.clone().text();
  if (!isResidencyError(res.status, text)) return res;
  for (const alt of [RESIDENCY_BASES]) {
    const r = await post(alt, voiceId, body);
    if (r.ok || !(r.status === 401 || r.status === 403)) {
      g.__elevenBase = alt;
      console.info(`[tts] ElevenLabs key belongs to ${alt}; set ELEVENLABS_BASE_URL=${alt} in .env to skip detection.`);
      return r;
    }
  }
  return new Response(
    `Your ElevenLabs key is for a data-residency stack, and neither ${RESIDENCY_BASES} accepted it. Set ELEVENLABS_BASE_URL in .env to your region's API URL (shown in your ElevenLabs workspace settings) and restart the server. Original error: ${text.slice(0, 200)}`,
    { status: 401 }
  );
}

const openrouterKey = () => process.env.OPENROUTER_API_KEY || "";
const azureKey = () => process.env.AZURE_SPEECH_KEY || "";

/** Why a provider can't be used (a missing key), or null. */
export function ttsConfigError(provider: TtsProvider = defaultTtsProvider()): string | null {
  const need = (v: string, name: string) => (v ? null : `${TTS_PROVIDERS[provider]} text-to-speech needs ${name} in .env (restart the server after adding it).`);
  switch (provider) {
    case "fish-openrouter":
      return need(openrouterKey(), "OPENROUTER_API_KEY");
    case "azure":
      return need(azureKey(), "AZURE_SPEECH_KEY") ?? need(process.env.AZURE_SPEECH_ENDPOINT || process.env.AZURE_SPEECH_REGION || "", "AZURE_SPEECH_ENDPOINT (or AZURE_SPEECH_REGION)");
    default:
      return need(key(), "ELEVENLABS_API_KEY");
  }
}

/**
 * Send a request with retries (5 attempts, exponential backoff) on network errors, 429 and 5xx.
 * Returns the OK response; throws on other errors.
 */
async function withRetries(label: string, send: () => Promise<Response>): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    const res = await send().catch((e) => e as Error);
    if (res instanceof Error) {
      lastErr = res;
      continue;
    }
    if (res.ok) return res;
    const msg = (await res.text()).slice(0, 400);
    lastErr = new Error(`${label} TTS HTTP ${res.status}: ${msg}`);
    if (res.status !== 429 && res.status < 500) throw lastErr;
  }
  throw lastErr;
}

// ── PCM helpers: everything ends up as 16 kHz mono 16-bit little-endian ─────────────────────────

function toInt16(buf: Buffer): Int16Array {
  const even = buf.length - (buf.length % 2);
  return new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + even));
}

/** Resample mono 16-bit audio to SAMPLE_RATE (box filter when downsampling, linear when upsampling). */
function resample(s: Int16Array, from: number): Int16Array {
  if (from === SAMPLE_RATE || !s.length) return s;
  const ratio = from / SAMPLE_RATE;
  const n = Math.floor(s.length / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    if (ratio > 1) {
      const a = Math.floor(i * ratio);
      const b = Math.min(s.length, Math.max(a + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = a; j < b; j++) sum += s[j];
      out[i] = Math.round(sum / (b - a));
    } else {
      const x = i * ratio;
      const a = Math.floor(x);
      const f = x - a;
      out[i] = Math.round(s[a] * (1 - f) + s[Math.min(a + 1, s.length - 1)] * f);
    }
  }
  return out;
}

/**
 * Audio bytes → 16 kHz mono 16-bit PCM. A WAV (RIFF) body is parsed (rate, channels, 16-bit or 32-bit
 * float); anything else is taken as raw 16-bit mono PCM at `rawRate`.
 */
function toPcm16k(buf: Buffer, rawRate: number): Buffer {
  let samples: Int16Array;
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") {
    let off = 12;
    let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
    let data: Buffer | null = null;
    while (off + 8 <= buf.length) {
      const id = buf.toString("ascii", off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      const body = buf.subarray(off + 8, Math.min(buf.length, off + 8 + size));
      if (id === "fmt ") fmt = { format: body.readUInt16LE(0), channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
      if (id === "data") {
        data = body;
        break;
      }
      off += 8 + size + (size % 2);
    }
    if (!fmt || !data) throw new Error("TTS returned a WAV without fmt/data chunks");
    const frames = Math.floor(data.length / ((fmt.bits / 8) * fmt.channels));
    samples = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < fmt.channels; c++) {
        const at = (i * fmt.channels + c) * (fmt.bits / 8);
        if (fmt.bits === 16) sum += data.readInt16LE(at);
        else if (fmt.bits === 32 && fmt.format === 3) sum += Math.max(-1, Math.min(1, data.readFloatLE(at))) * 32767;
        else throw new Error(`TTS returned ${fmt.bits}-bit WAV (format ${fmt.format}); only 16-bit PCM and 32-bit float are supported`);
      }
      samples[i] = Math.round(sum / fmt.channels);
    }
    samples = resample(samples, fmt.rate);
  } else {
    samples = resample(toInt16(buf), rawRate);
  }
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

// ── ElevenLabs ──────────────────────────────────────────────────────────────────────────────────

async function speakElevenLabs(text: string, voiceId: string, model: string, previous: string, next: string, languageCode?: string): Promise<Buffer> {
  const body: Record<string, unknown> = { text, model_id: model };
  // eleven_v3 rejects previous_text / next_text (unsupported_model); the other models use them for smoother turns.
  if (!/v3/.test(model)) Object.assign(body, { previous_text: previous || undefined, next_text: next || undefined });
  if (languageCode && /turbo|flash/.test(model)) body.language_code = languageCode; // only these models accept it
  const res = await withRetries("ElevenLabs", () => sendTts(voiceId, body));
  return Buffer.from(await res.arrayBuffer()); // already pcm_16000
}

// ── Fish Audio through OpenRouter ───────────────────────────────────────────────────────────────

const orState = globalThis as unknown as { __orTtsFormat?: "wav" | "pcm" };

/**
 * OpenRouter /audio/speech (OpenAI-style). WAV is asked for first because its header carries the sample
 * rate; if the model refuses WAV, raw PCM (16-bit LE) is used from then on, at the rate given in the
 * Content-Type (rate=…) or OPENROUTER_TTS_PCM_SAMPLE_RATE (default 44100, Fish Audio's native rate).
 */
async function speakOpenRouter(text: string, voice: string, model: string): Promise<Buffer> {
  const base = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const send = (format: "wav" | "pcm") =>
    fetch(`${base}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${openrouterKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: text,
        voice: voice || undefined,
        response_format: format,
        ...(model.startsWith("fish-audio/") ? { provider: { only: ["fish-audio"] } } : {}),
      }),
      signal: AbortSignal.timeout(120_000),
    });
  let format = orState.__orTtsFormat ?? "wav";
  let res: Response;
  try {
    res = await withRetries("OpenRouter", () => send(format));
  } catch (e) {
    // A 4xx on the first WAV attempt: the model may not offer WAV. Try PCM once before giving up.
    if (format !== "wav" || !/HTTP 4\d\d/.test(String((e as Error).message)) || /HTTP 40[13]/.test(String((e as Error).message))) throw e;
    format = "pcm";
    res = await withRetries("OpenRouter", () => send(format));
  }
  orState.__orTtsFormat = format;
  const buf = Buffer.from(await res.arrayBuffer());
  const rate = Number(/rate=(\d+)/i.exec(res.headers.get("content-type") ?? "")?.[1]) || Number(process.env.OPENROUTER_TTS_PCM_SAMPLE_RATE) || 44100;
  return toPcm16k(buf, rate);
}

// ── Azure AI Speech ─────────────────────────────────────────────────────────────────────────────

const azState = globalThis as unknown as { __azTtsUrl?: string };

/** Candidate synthesis URLs: a regional host, or a resource's custom domain (two documented path forms). */
function azureUrls(): string[] {
  const ep = (process.env.AZURE_SPEECH_ENDPOINT || "").trim();
  if (ep) {
    const origin = new URL(ep).origin;
    if (/\.tts\.speech\.microsoft\.com$/i.test(new URL(ep).host)) return [`${origin}/cognitiveservices/v1`];
    return [`${origin}/cognitiveservices/v1`, `${origin}/tts/cognitiveservices/v1`];
  }
  return [`https://${(process.env.AZURE_SPEECH_REGION || "").trim()}.tts.speech.microsoft.com/cognitiveservices/v1`];
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

async function speakAzure(text: string, voice: string): Promise<Buffer> {
  const lang = /^([a-z]{2,3}-[A-Z]{2,4})/.exec(voice)?.[1] ?? "en-US";
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${xml(voice)}">${xml(text)}</voice></speak>`;
  const send = (url: string) =>
    fetch(url, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": azureKey(),
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": "raw-16khz-16bit-mono-pcm",
        "User-Agent": "asr-evals",
      },
      body: ssml,
      signal: AbortSignal.timeout(120_000),
    });
  const urls = azState.__azTtsUrl ? [azState.__azTtsUrl] : azureUrls();
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const res = await withRetries("Azure Speech", () => send(url));
      azState.__azTtsUrl = url;
      return toPcm16k(Buffer.from(await res.arrayBuffer()), SAMPLE_RATE);
    } catch (e) {
      lastErr = e;
      if (!/HTTP 404/.test(String((e as Error).message))) throw e; // wrong path form: try the next one
    }
  }
  throw lastErr;
}

/** WAV header for mono 16-bit PCM. */
function wavHeader(dataBytes: number) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(SAMPLE_RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** Synthesize a conversation into one WAV. Returns the file and its exact duration. */
export async function synthesizeConversation(
  turns: Turn[],
  opts: { provider?: TtsProvider; voices: Voices; model: string; languageCode?: string; pauseMs?: number; concurrency?: number; onProgress?: (done: number, total: number) => void }
): Promise<{ wav: Buffer; durationSec: number }> {
  const provider = opts.provider ?? "elevenlabs";
  const err = ttsConfigError(provider);
  if (err) throw new Error(err);
  const voices = opts.voices.length ? opts.voices : ttsDefaults(provider).voices;
  const order = speakerOrder(turns);
  const voiceOf = (t: Turn) => voices[(order.get(t.speaker.trim().toLowerCase()) ?? 0) % voices.length];
  const pcm: Buffer[] = new Array(turns.length);
  let done = 0;
  await pool(
    turns.map((t, i) => ({ t, i })),
    opts.concurrency ?? 3,
    async ({ t, i }) => {
      const same = (j: number) => (turns[j] && turns[j].speaker === t.speaker ? turns[j].text : "");
      pcm[i] =
        provider === "fish-openrouter"
          ? await speakOpenRouter(t.text, voiceOf(t), opts.model)
          : provider === "azure"
            ? await speakAzure(t.text, voiceOf(t))
            : await speakElevenLabs(t.text, voiceOf(t), opts.model, same(i - 1), same(i + 1), opts.languageCode);
      opts.onProgress?.(++done, turns.length);
    }
  );
  const pause = Buffer.alloc(Math.round(((opts.pauseMs ?? 350) / 1000) * SAMPLE_RATE) * 2);
  const parts: Buffer[] = [];
  pcm.forEach((p, i) => {
    if (i) parts.push(pause);
    parts.push(p.length % 2 ? p.subarray(0, p.length - 1) : p);
  });
  const data = Buffer.concat(parts);
  return { wav: Buffer.concat([wavHeader(data.length), data]), durationSec: data.length / 2 / SAMPLE_RATE };
}
