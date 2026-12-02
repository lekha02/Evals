/**
 * Parse reference transcripts from JSON / JSONL / TXT (files or pasted text)
 * and match them to audio files by basename. Pure TS — runs in the browser.
 *
 * Supported shapes:
 *   JSON array  : [{ "audio": "a.mp3", "text": "..." }, ...]
 *   JSON object : { "a.mp3": "...", "b": "..." }  or { "data": [ ...items ] }
 *   JSONL       : one item per line (NeMo manifest style: {"audio_filepath": ..., "text": ...})
 *   TXT lines   : "a.mp3<TAB>text", "a|text", or "a text" (LibriSpeech style)
 *   TXT per-file: a.txt next to a.mp3 → whole file is the reference
 */

export const KEY_FIELDS = ["audio", "audio_filepath", "audio_file", "file", "filename", "file_name", "path", "id", "key", "name"];
const TEXT_FIELDS = ["text", "transcript", "transcription", "reference", "sentence", "normalized_text", "label"];

export function baseKey(name: string) {
  const base = name.replace(/\\/g, "/").split("/").pop() || name;
  return base.replace(/\.[a-z0-9]{1,5}$/i, "").trim().toLowerCase();
}

function pick(obj: Record<string, unknown>, fields: string[]) {
  for (const f of fields) {
    const v = obj[f];
    if (typeof v === "string" || typeof v === "number") return String(v);
  }
  return undefined;
}

function addItem(map: Map<string, string>, item: unknown, fallbackKey?: string) {
  if (typeof item === "string" && fallbackKey) {
    map.set(baseKey(fallbackKey), item);
    return;
  }
  if (!item || typeof item !== "object") return;
  const o = item as Record<string, unknown>;
  const key = pick(o, KEY_FIELDS) ?? fallbackKey;
  const text = pick(o, TEXT_FIELDS);
  if (key && text !== undefined) map.set(baseKey(key), text);
}

function parseJsonValue(map: Map<string, string>, v: unknown) {
  if (Array.isArray(v)) return v.forEach((it) => addItem(map, it));
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["data", "samples", "items", "references"]) {
      if (Array.isArray(o[k])) return (o[k] as unknown[]).forEach((it) => addItem(map, it));
    }
    if (pick(o, TEXT_FIELDS) !== undefined && pick(o, KEY_FIELDS) !== undefined) return addItem(map, o);
    for (const [k, val] of Object.entries(o)) addItem(map, val, k);
  }
}

function parseLines(map: Map<string, string>, text: string) {
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    const m = l.match(/^([^\t|]+?)\s*[\t|]\s*(.*)$/) || l.match(/^(\S+)\s+(.*)$/);
    if (m) map.set(baseKey(m[1]), m[2].trim());
  }
}

/** Parse a blob of text whose format is inferred (json → jsonl → lines). */
export function parseReferenceText(text: string, map = new Map<string, string>()) {
  const t = text.trim();
  if (!t) return map;
  if (t.startsWith("[") || t.startsWith("{")) {
    try {
      parseJsonValue(map, JSON.parse(t));
      return map;
    } catch {
      /* maybe JSONL */
    }
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    try {
      lines.forEach((l) => addItem(map, JSON.parse(l)));
      return map;
    } catch {
      /* fall through */
    }
  }
  parseLines(map, t);
  return map;
}

export type RefFile = { name: string; text: string };

/**
 * Build a reference map from files. A .txt whose basename matches an audio file
 * is treated as that clip's full transcript; other files are parsed as lists.
 */
export function buildReferenceMap(files: RefFile[], audioNames: string[], pasted = "") {
  const audioKeys = new Set(audioNames.map(baseKey));
  const map = new Map<string, string>();
  for (const f of files) {
    const k = baseKey(f.name);
    if (f.name.toLowerCase().endsWith(".txt") && audioKeys.has(k)) map.set(k, f.text.trim());
    else parseReferenceText(f.text, map);
  }
  if (pasted.trim()) parseReferenceText(pasted, map);
  return map;
}
