import { parseBuffer } from "music-metadata";

export const AUDIO_EXTS = ["mp3", "wav", "m4a", "flac", "ogg", "webm", "mp4", "aac", "opus"];

const MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  webm: "audio/webm",
};

export function mimeFor(filename: string, fallback?: string) {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  return MIME[ext] || fallback || "application/octet-stream";
}

export async function audioDurationSec(data: Buffer, mimeType: string): Promise<number> {
  try {
    const meta = await parseBuffer(new Uint8Array(data), { mimeType }, { duration: true });
    return meta.format.duration ?? 0;
  } catch {
    return 0;
  }
}
