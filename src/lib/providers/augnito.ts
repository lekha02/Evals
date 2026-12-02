/**
 * Augnito Ambient adapter.
 *
 * The official `augnitoambientsdk` is browser-only for recording (it captures the mic with an
 * AudioWorklet and streams it from a Web Worker), so this file replays the SDK's recorder protocol
 * with a pre-recorded file, then uses the SDK itself to fetch the finished job:
 *
 *   1. Decode the file to 16 kHz mono 16-bit PCM (what the SDK's worklet produces).
 *   2. Open wss://<server>/ambient/v1/stream-job?filetype=wav&noteparams=…&subscriptioncode=…&accesskey=…&usertag=…
 *   3. Send 15 s packets, each prefixed with the SDK's 16-byte header: "@BSR" + int64 BE sequence id + isLast byte.
 *   4. Send a header-only packet with isLast=1 (end of stream); the server replies ACK "RECEIVED_EOS".
 *   5. Keep the socket open: the server pushes STATUS updates, then TRANSCRIPT / NOTE / CODES when the job is done.
 *      Augnito always generates the clinical note and only releases the transcript after it, so there is no
 *      transcript-only mode. Fallback: poll POST /ambient/v1/fetch-job every options.pollMs.
 *
 * Model config:
 *   baseUrl   – server host, e.g. in-apis-ambient.augnito.ai (https:// optional)
 *   apiKeyEnv – env var holding the Access Key (default AUGNITO_ACCESS_KEY)
 *   options   – { subscriptionCodeEnv?, userTagEnv?, userTag?, noteParams?, waitSec?, pollMs?, output? }
 */
import { execFile } from "node:child_process";
import { isEnvName } from "../envName";
import type { AudioInput, ModelConfig, Transcription } from "./index";

const SAMPLE_RATE = 16000;
const PACKET_SECONDS = 15; // SDK uses bufferInterval: 15
const DEFAULT_SERVER = "in-apis-ambient.augnito.ai";
const DEFAULT_NOTE_PARAMS = { Region: 1, NoteType: 1, Gender: 0 };

type Opts = {
  subscriptionCodeEnv?: string;
  userTagEnv?: string;
  userTag?: string;
  noteParams?: Record<string, unknown> | string;
  waitSec?: number;
  pollMs?: number;
  output?: "transcript" | "note";
};

function envValue(name: string, label: string): string {
  if (!isEnvName(name)) throw new Error(`Augnito: ${label} must be an env var NAME (e.g. AUGNITO_ACCESS_KEY), not the value itself.`);
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Augnito: env var ${name} (${label}) is not set. Add ${name}=... to .env and restart the server.`);
  return v;
}

export function augnitoCredentials(m: ModelConfig) {
  const o = (m.options || {}) as Opts;
  const server = (m.baseUrl?.trim() || DEFAULT_SERVER).replace(/^(https?|wss?):\/\//i, "").replace(/\/+$/, "");
  const accessKey = envValue(m.apiKeyEnv?.trim() || "AUGNITO_ACCESS_KEY", "Access Key");
  const subscriptionCode = envValue(o.subscriptionCodeEnv || "AUGNITO_SUBSCRIPTION_CODE", "Subscription Code");
  const userTag = o.userTag?.trim() || envValue(o.userTagEnv || "AUGNITO_USER_TAG", "User Tag");
  return { server, accessKey, subscriptionCode, userTag };
}

// ── Audio decoding → 16 kHz mono Int16 PCM ────────────────────────────────

function decodeWav(buf: Buffer): Int16Array | null {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  let off = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      let format = buf.readUInt16LE(body);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24); // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data" && fmt) {
      const end = Math.min(buf.length, body + size);
      const { format, channels, rate, bits } = fmt;
      const bps = bits / 8;
      const frames = Math.floor((end - body) / (bps * channels));
      const read = (p: number): number => {
        if (format === 3 && bits === 32) return buf.readFloatLE(p);
        if (format === 3 && bits === 64) return buf.readDoubleLE(p);
        if (format !== 1) throw new Error(`Augnito: unsupported WAV encoding (format ${format}). Install ffmpeg to convert it.`);
        if (bits === 16) return buf.readInt16LE(p) / 32768;
        if (bits === 8) return (buf.readUInt8(p) - 128) / 128;
        if (bits === 24) return buf.readIntLE(p, 3) / 8388608;
        if (bits === 32) return buf.readInt32LE(p) / 2147483648;
        throw new Error(`Augnito: unsupported WAV bit depth ${bits}.`);
      };
      const mono = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < channels; c++) s += read(body + (i * channels + c) * bps);
        mono[i] = s / channels;
      }
      return toInt16(resample(mono, rate, SAMPLE_RATE));
    }
    off = body + size + (size % 2);
  }
  throw new Error("Augnito: WAV file has no readable fmt/data chunk.");
}

function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(x.length / ratio));
  if (ratio > 1) {
    // Downsample by averaging each window (same idea as the SDK worklet).
    for (let i = 0; i < out.length; i++) {
      const a = Math.floor(i * ratio);
      const b = Math.min(x.length, Math.floor((i + 1) * ratio));
      let s = 0;
      for (let j = a; j < b; j++) s += x[j];
      out[i] = b > a ? s / (b - a) : 0;
    }
  } else {
    for (let i = 0; i < out.length; i++) {
      const p = i * ratio;
      const j = Math.floor(p);
      const f = p - j;
      out[i] = x[j] * (1 - f) + (x[j + 1] ?? x[j]) * f;
    }
  }
  return out;
}

function toInt16(x: Float32Array): Int16Array {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = Math.max(-1, Math.min(1, x[i])) * 0x7fff;
  return out;
}

function decodeWithFfmpeg(a: AudioInput): Promise<Int16Array> {
  const bin = process.env.FFMPEG_PATH || "ffmpeg";
  return new Promise((resolve, reject) => {
    const p = execFile(
      bin,
      ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "pipe:1"],
      { encoding: "buffer", maxBuffer: 1024 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
          return reject(
            new Error(
              missing
                ? `Augnito needs 16 kHz PCM audio. "${a.filename}" is not a WAV file, and ffmpeg was not found to convert it. Install ffmpeg (brew install ffmpeg) or set FFMPEG_PATH in .env.`
                : `ffmpeg failed to decode ${a.filename}: ${String(stderr).slice(0, 300)}`
            )
          );
        }
        const b = stdout as Buffer;
        resolve(new Int16Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 2)).slice());
      }
    );
    p.stdin?.on("error", () => {}); // ffmpeg may close stdin early on bad input; the callback reports it
    p.stdin?.end(a.data);
  });
}

async function toPcm16k(a: AudioInput): Promise<Int16Array> {
  return decodeWav(a.data) ?? (await decodeWithFfmpeg(a));
}

// ── Streaming (mirrors augnitorecorder's Executor/Worker) ─────────────────

function packet(seq: number, isLast: boolean, pcm?: Int16Array): Uint8Array {
  const pcmBytes = pcm ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength) : new Uint8Array(0);
  const out = new Uint8Array(16 + pcmBytes.byteLength);
  const view = new DataView(out.buffer);
  out.set([0x40, 0x42, 0x53, 0x52], 0); // "@BSR"
  view.setBigInt64(4, BigInt(seq), false);
  view.setUint8(12, isLast ? 1 : 0);
  out.set(pcmBytes, 16);
  return out;
}

/** The SDK worklet appends ~2 s of very low noise on stop so the last word is recognised. */
function trailingNoise(): Int16Array {
  const n = SAMPLE_RATE * 2;
  const out = new Int16Array(n);
  const amp = 0.0003 * 0x7fff;
  for (let i = 0; i < n; i++) out[i] = (Math.random() * 2 - 1) * amp;
  return out;
}

type StreamResult = {
  jobId: string;
  eosAt: number; // performance.now() when the server ACKed end of stream
  statusAt: Record<string, number>; // job STATUS name → performance.now() when it arrived
  transcript?: string; // pushed on the socket once the job finishes (after the note)
};

/**
 * Streams the audio, then keeps the socket open: the server pushes STATUS updates
 * (JOBINITIATED → TRANSCRIBED → SOAPGENERATED) and finally TRANSCRIPT / NOTE / CODES messages.
 * Resolves as soon as the transcript arrives (when wantTranscript), else when the server closes
 * the socket. If the socket drops after end of stream, resolves without output and the caller
 * falls back to polling fetch-job.
 */
function streamJob(url: string, pcm: Int16Array, timeoutMs: number, wantTranscript: boolean): Promise<StreamResult> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const r: StreamResult = { jobId: "", eosAt: 0, statusAt: {} };
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (r.eosAt && r.jobId) resolve(r); // past end of stream: anything missing is fetched by polling
      else reject(err ?? new Error(r.jobId ? "Augnito: socket closed before end of stream was acknowledged." : "Augnito: stream ended without a JobID from the server."));
    };
    const timer = setTimeout(() => finish(new Error("Augnito: timed out waiting for the stream to finish.")), timeoutMs);

    ws.onopen = async () => {
      const step = SAMPLE_RATE * PACKET_SECONDS;
      const all = new Int16Array(pcm.length + SAMPLE_RATE * 2);
      all.set(pcm, 0);
      all.set(trailingNoise(), pcm.length);
      let seq = 0;
      for (let i = 0; i < all.length; i += step) {
        if (settled) return;
        ws.send(packet(++seq, false, all.subarray(i, i + step)));
        while (ws.bufferedAmount > 1 << 20 && !settled) await new Promise((res) => setTimeout(res, 20));
      }
      ws.send(packet(++seq, true)); // end of stream
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string" || ev.data === "PING") return;
      let msg: { Type?: string; JobID?: string; Data?: unknown; Status?: string; Event?: { Type?: string } };
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.JobID && !r.jobId) r.jobId = msg.JobID;
      const type = String(msg.Type || "").toLowerCase();
      if (type === "meta") {
        if (msg.Event?.Type === "INVALID_AUTH_CREDENTIALS") {
          r.eosAt = 0;
          finish(new Error("Augnito: invalid Subscription Code / Access Key / User Tag (INVALID_AUTH_CREDENTIALS)."));
        }
      } else if (type === "error") {
        const e = new Error(`Augnito stream error: ${typeof msg.Data === "string" ? msg.Data : JSON.stringify(msg.Data)}`);
        if (!r.eosAt) finish(e);
      } else if (type === "ack" && typeof msg.Data === "string" && msg.Data.toUpperCase() === "RECEIVED_EOS") {
        r.eosAt ||= performance.now();
      } else if (type === "status" && msg.Status) {
        r.statusAt[msg.Status] ??= performance.now();
      } else if (type === "transcript") {
        r.transcript = transcriptText(msg.Data);
        if (wantTranscript && r.transcript) finish();
      } else if (type === "codes") {
        finish(); // last message of a finished job
      }
    };

    ws.onerror = () => finish(new Error(`Augnito: WebSocket error connecting to ${new URL(url).host}. Check the server name and your network.`));
    ws.onclose = (ev) => finish(new Error(`Augnito: socket closed before a job was created (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ""}).`));
  });
}

// ── Output extraction ─────────────────────────────────────────────────────

function transcriptText(t: unknown): string {
  if (t == null) return "";
  if (typeof t === "string") {
    const s = t.trim();
    if (s.startsWith("[") || s.startsWith("{")) {
      try {
        return transcriptText(JSON.parse(s));
      } catch {}
    }
    return s;
  }
  if (Array.isArray(t)) return t.map(transcriptText).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (typeof t === "object") {
    const o = t as Record<string, unknown>;
    for (const k of ["text", "Text", "Transcript", "transcript", "Items", "Data"]) if (k in o) return transcriptText(o[k]);
  }
  return "";
}

type FetchJobResponse = { Status?: number; ServerMessage?: string; Data?: { Transcript?: unknown; Note?: unknown; FormattedSoap?: unknown } | null };

/**
 * Poll POST /ambient/v1/fetch-job until the job has output. Same request as the SDK's
 * getSummarizedNote, but without its fixed 1 s initial sleep and 5.2 s retry gap, which added
 * 1–6 s of client-side wait to every sample. HTTP 417 = job still processing.
 */
async function fetchJob(server: string, creds: ReturnType<typeof augnitoCredentials>, jobId: string, waitSec: number, pollMs: number) {
  const body = JSON.stringify({ SubscriptionCode: creds.subscriptionCode, AccessKey: creds.accessKey, UserTag: creds.userTag, JobID: jobId });
  const deadline = Date.now() + waitSec * 1000;
  let polls = 0;
  let last = "";
  while (true) {
    polls++;
    try {
      const res = await fetch(`https://${server}/ambient/v1/fetch-job`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      if (res.ok) {
        const json = JSON.parse(text) as FetchJobResponse;
        if (json.Status === 200 && json.Data) return { res: json, polls };
        last = json.ServerMessage || `Status ${json.Status}${json.Status === 200 ? " (no data yet)" : ""}`;
      } else {
        let code = String(res.status);
        let msg = text.slice(0, 300);
        try {
          const e = JSON.parse(text);
          code = String(e.code ?? code);
          msg = e.message ?? msg;
        } catch {}
        if (code !== "417" && res.status !== 417 && res.status < 500) throw new Error(`Augnito fetch-job HTTP ${res.status} (${code}): ${msg}`);
        last = `${code}: ${msg}`;
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Augnito fetch-job HTTP")) throw e;
      last = (e as Error)?.message || String(e); // network blip: keep polling
    }
    if (Date.now() + pollMs > deadline) {
      throw new Error(`Augnito: job ${jobId} produced no output within ${waitSec}s (last: ${last}). Raise options.waitSec if notes take longer.`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export async function augnito(m: ModelConfig, a: AudioInput): Promise<Transcription> {
  const o = (m.options || {}) as Opts;
  const creds = augnitoCredentials(m);
  const noteParams = typeof o.noteParams === "string" ? o.noteParams : JSON.stringify(o.noteParams || DEFAULT_NOTE_PARAMS);
  const waitSec = Number(o.waitSec) || 300;
  const pollMs = Math.max(250, Number(o.pollMs) || 1000);

  const t0 = performance.now();
  const pcm = await toPcm16k(a);
  if (!pcm.length) throw new Error("Augnito: decoded audio is empty.");
  const t1 = performance.now();

  const q = new URLSearchParams({
    filetype: "wav",
    noteparams: noteParams,
    subscriptioncode: creds.subscriptionCode,
    accesskey: creds.accessKey,
    usertag: creds.userTag,
    // The server fails the job ("unable to update job") if the name contains "." or "-".
    filename: a.filename.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9 _]+/g, "_").slice(0, 100) || "eval_audio",
  });
  const audioSec = pcm.length / SAMPLE_RATE;
  const wantTranscript = o.output !== "note";
  const stream = await streamJob(`wss://${creds.server}/ambient/v1/stream-job?${q}`, pcm, (audioSec + 120 + waitSec) * 1000, wantTranscript);
  const { jobId, eosAt } = stream;

  // The socket normally delivers the transcript; poll fetch-job only if it didn't (dropped socket, note output).
  let text = wantTranscript ? stream.transcript ?? "" : "";
  let polls = 0;
  let res: FetchJobResponse | undefined;
  if (!text) {
    const left = Math.max(30, waitSec - (performance.now() - eosAt) / 1000);
    ({ res, polls } = await fetchJob(creds.server, creds, jobId, left, pollMs));
    const data = res.Data!;
    text = wantTranscript ? transcriptText(data.Transcript) : transcriptText(data.Note ?? data.FormattedSoap);
  }
  const t3 = performance.now();
  if (!text) throw new Error(`Augnito: job ${jobId} returned no ${wantTranscript ? "transcript" : "note"} text.`);

  // decode = local audio conversion (client side); upload = WebSocket stream until the server ACKs end of stream;
  // transcribed = end of stream → server reports TRANSCRIBED (speech recognition done, ASR-only time);
  // processing = end of stream → text received. Augnito only releases the transcript after the clinical
  // note is generated, so processing − transcribed ≈ note generation time.
  const ms = (t: number | undefined) => (t == null ? undefined : t - eosAt);
  const timings: Record<string, number> = { decodeMs: t1 - t0, uploadMs: eosAt - t1, processingMs: t3 - eosAt, polls };
  const transcribedMs = ms(stream.statusAt.TRANSCRIBED);
  if (transcribedMs != null) timings.transcribedMs = transcribedMs;
  const statusMs = Object.fromEntries(Object.entries(stream.statusAt).map(([k, v]) => [k, Math.round(v - eosAt)]));
  return { text, timings, raw: { jobId, timings, statusMs, ...(res ?? {}) } };
}

