/**
 * ElevenLabs text-to-speech for generated conversations.
 *
 * Voices are numbered: Speaker 1 = the first person who talks in the conversation, Speaker 2 = the
 * second, and so on (by first appearance of each speaker label). With more speakers than voices, the
 * voices are reused in turn.
 *
 * Each turn is synthesized with its speaker's voice as raw 16 kHz PCM (previous/next turn text is
 * sent for natural prosody), then all turns are joined into one mono 16-bit WAV with a short pause
 * between them. 16 kHz WAV is what most ASR models use internally, keeps 10 minutes at ~19 MB
 * (under the 25 MB upload limit of OpenAI/Groq), and is accepted by Augnito without ffmpeg.
 *
 * Env: ELEVENLABS_API_KEY (or ELEVENLABS_TTS_API_KEY), ELEVENLABS_TTS_MODEL,
 *      ELEVENLABS_BASE_URL (data-residency keys: https://api.in.residency.elevenlabs.io or
 *      https://api.eu.residency.elevenlabs.io; auto-detected when not set),
 *      ELEVENLABS_VOICE_IDS (comma-separated: Speaker 1, Speaker 2, …).
 */
import { pool } from "./pool";

export const SAMPLE_RATE = 16000;

export type Turn = { speaker: string; text: string };
/** Voice IDs by speaker number: [Speaker 1, Speaker 2, …]. */
export type Voices = string[];

// ElevenLabs default library voices (override in .env or per batch).
export const DEFAULT_VOICES: Voices = [
  "JBFqnCBsd6RMkjVDRZzb", // George (male)
  "EXAVITQu4vr4xnSDxMaL", // Sarah (female)
  "Xb7hH8MSUJpSbSDYk0k2", // Alice (female)
  "IKne3meq5aSn9XLyUdCD", // Charlie (male)
];
export const MAX_VOICES = 8;
const VOICE_ID_RE = /^[A-Za-z0-9]{8,40}$/;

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

export function ttsDefaults() {
  const e = process.env;
  const fromEnv = toVoiceList(e.ELEVENLABS_VOICE_IDS ?? "");
  return {
    model: e.ELEVENLABS_TTS_MODEL || "eleven_multilingual_v2",
    voices: fromEnv.length ? fromEnv : DEFAULT_VOICES,
  };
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

export function ttsConfigError() {
  return key() ? null : "Text-to-speech needs ELEVENLABS_API_KEY in .env (restart the server after adding it).";
}


async function speak(text: string, voiceId: string, model: string, previous: string, next: string, languageCode?: string): Promise<Buffer> {
  const body: Record<string, unknown> = { text, model_id: model };
  // eleven_v3 rejects previous_text / next_text (unsupported_model); the other models use them for smoother turns.
  if (!/v3/.test(model)) Object.assign(body, { previous_text: previous || undefined, next_text: next || undefined });
  if (languageCode && /turbo|flash/.test(model)) body.language_code = languageCode; // only these models accept it
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    const res = await sendTts(voiceId, body).catch((e) => e as Error);
    if (res instanceof Error) {
      lastErr = res;
      continue;
    }
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const msg = (await res.text()).slice(0, 400);
    lastErr = new Error(`ElevenLabs TTS HTTP ${res.status}: ${msg}`);
    if (res.status !== 429 && res.status < 500) throw lastErr;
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
  opts: { voices: Voices; model: string; languageCode?: string; pauseMs?: number; concurrency?: number; onProgress?: (done: number, total: number) => void }
): Promise<{ wav: Buffer; durationSec: number }> {
  const err = ttsConfigError();
  if (err) throw new Error(err);
  const voices = opts.voices.length ? opts.voices : DEFAULT_VOICES;
  const order = speakerOrder(turns);
  const voiceOf = (t: Turn) => voices[(order.get(t.speaker.trim().toLowerCase()) ?? 0) % voices.length];
  const pcm: Buffer[] = new Array(turns.length);
  let done = 0;
  await pool(
    turns.map((t, i) => ({ t, i })),
    opts.concurrency ?? 3,
    async ({ t, i }) => {
      const same = (j: number) => (turns[j] && turns[j].speaker === t.speaker ? turns[j].text : "");
      pcm[i] = await speak(t.text, voiceOf(t), opts.model, same(i - 1), same(i + 1), opts.languageCode);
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
