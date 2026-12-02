/**
 * Clinical findings attached to a sample: entities in the reference transcript with
 * character spans, used for the clinical term error rate (CTER). Pure TS — runs in the browser.
 *
 * Accepted shapes for one clip's findings:
 *   tuples : [["allergy", "clinical_findings", [[15, 22]]], ["Dolo 650", "drugs", [[58, 66]]]]
 *   objects: [{ "text": "allergy", "label": "clinical_findings", "start": 15, "end": 22 }]
 *            ("spans": [[s, e]] instead of start/end also works)
 *
 * Accepted files (see buildFindingsMap):
 *   one file per clip  : clip_001.json / clip_001.findings.json / clip_001_findings.json → the array above
 *   one combined file  : { "clip_001.mp3": [...], ... }  or  [{ "audio": "clip_001.mp3", "findings": [...] }]
 *   JSONL              : one { "audio": ..., "findings": [...] } per line
 *   reference JSON with a findings / entities / medical_entities / annotations field per entry
 */
import { baseKey, KEY_FIELDS, type RefFile } from "./references";

export type Finding = { text: string; label: string; spans: [number, number][] };

const FINDINGS_FIELDS = ["findings", "clinical_findings", "medical_entities", "entities", "annotations", "ner", "terms"];
/** Any other field whose name looks like it holds findings, e.g. "medical_entities", "clinical_entities". */
const FINDINGS_FIELD_RE = /(entit|finding|annotation|^ner$|^ner_|_ner$)/i;

/** Findings stored in one entry's fields (known names first, then look-alike names). */
function findingsIn(o: Record<string, unknown>) {
  const keys = [...FINDINGS_FIELDS.filter((f) => f in o), ...Object.keys(o).filter((k) => !FINDINGS_FIELDS.includes(k) && FINDINGS_FIELD_RE.test(k))];
  for (const k of keys) {
    const parsed = parseFindings(o[k]);
    if (parsed) return parsed;
  }
  return null;
}
const AUDIO_EXT = /\.(mp3|wav|m4a|flac|ogg|webm|mp4|aac|opus)$/i;
const FINDINGS_SUFFIX = /[._\- ](findings|clinical_findings|entities|annotations|ner|labels)$/i;

function toSpan(v: unknown): [number, number] | null {
  if (Array.isArray(v) && v.length >= 2 && Number.isFinite(Number(v[0])) && Number.isFinite(Number(v[1]))) {
    const s = Math.max(0, Math.floor(Number(v[0])));
    const e = Math.floor(Number(v[1]));
    return e > s ? [s, e] : null;
  }
  return null;
}

function toSpans(v: unknown): [number, number][] {
  if (!Array.isArray(v)) return [];
  const one = toSpan(v); // a single [s, e]
  if (one && !Array.isArray(v[0])) return [one];
  return v.map(toSpan).filter((s): s is [number, number] => s != null);
}

function toFinding(item: unknown): Finding | null {
  if (Array.isArray(item)) {
    const [text, label, spans] = item;
    if (typeof text !== "string" || !text.trim()) return null;
    return { text: text.trim(), label: typeof label === "string" && label.trim() ? label.trim() : "clinical_findings", spans: toSpans(spans) };
  }
  if (item && typeof item === "object") {
    const o = item as Record<string, unknown>;
    const text = [o.text, o.term, o.entity, o.value, o.word].find((x) => typeof x === "string" && x.trim()) as string | undefined;
    if (!text) return null;
    const label = [o.label, o.type, o.category, o.entity_type, o.entity_group].find((x) => typeof x === "string" && x.trim()) as string | undefined;
    const spans = o.spans ? toSpans(o.spans) : o.start != null && o.end != null ? toSpans([o.start, o.end]) : [];
    return { text: text.trim(), label: label?.trim() || "clinical_findings", spans };
  }
  return null;
}

/** Parse one clip's findings; null if `v` doesn't look like a findings list. */
export function parseFindings(v: unknown): Finding[] | null {
  if (!Array.isArray(v)) return null;
  if (!v.length) return [];
  const looksLikeFinding = (x: unknown) =>
    (Array.isArray(x) && typeof x[0] === "string" && (x.length < 2 || typeof x[1] === "string")) ||
    (!!x && typeof x === "object" && !Array.isArray(x) && FINDINGS_ITEM_KEYS.some((k) => k in (x as object)) && !hasKeyField(x));
  if (!v.every(looksLikeFinding)) return null;
  // Drop exact duplicates (same text, label and spans) so they aren't counted twice.
  const seen = new Set<string>();
  return v
    .map(toFinding)
    .filter((f): f is Finding => f != null)
    .filter((f) => {
      const k = JSON.stringify([f.text.toLowerCase(), f.label, f.spans]);
      return !seen.has(k) && !!seen.add(k);
    });
}
const FINDINGS_ITEM_KEYS = ["text", "term", "entity", "value", "word"];
function hasKeyField(x: unknown) {
  return KEY_FIELDS.some((k) => k in (x as object) && k !== "id" && k !== "name");
}

/** Matching key for a findings file name: strips .json, a "findings"-style suffix and an audio extension. */
function findingsFileKey(name: string) {
  let k = baseKey(name).replace(FINDINGS_SUFFIX, "");
  if (AUDIO_EXT.test(k)) k = baseKey(k);
  return k;
}

function pickKey(o: Record<string, unknown>) {
  for (const f of KEY_FIELDS) {
    const v = o[f];
    if (typeof v === "string" || typeof v === "number") return String(v);
  }
  return undefined;
}

function addEntries(map: Map<string, Finding[]>, v: unknown) {
  const addItem = (it: unknown) => {
    if (!it || typeof it !== "object" || Array.isArray(it)) return;
    const o = it as Record<string, unknown>;
    const key = pickKey(o);
    if (!key) return;
    const parsed = findingsIn(o);
    if (parsed) map.set(baseKey(key), parsed);
  };
  if (Array.isArray(v)) return v.forEach(addItem);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["data", "samples", "items", "references"]) if (Array.isArray(o[k])) return (o[k] as unknown[]).forEach(addItem);
    if (pickKey(o)) return addItem(o);
    for (const [k, val] of Object.entries(o)) {
      const parsed = parseFindings(val) ?? (val && typeof val === "object" && !Array.isArray(val) ? findingsIn(val as Record<string, unknown>) : null);
      if (parsed) map.set(baseKey(k), parsed);
    }
  }
}

/** Build basename → findings from uploaded files (any of the shapes in the header comment). */
export function buildFindingsMap(files: RefFile[]) {
  const map = new Map<string, Finding[]>();
  for (const f of files) {
    const t = f.text.trim();
    if (!t.startsWith("[") && !t.startsWith("{")) continue;
    let value: unknown;
    try {
      value = JSON.parse(t);
    } catch {
      // JSONL: one entry per line
      for (const line of t.split(/\r?\n/)) {
        try {
          if (line.trim()) addEntries(map, JSON.parse(line));
        } catch {
          /* skip bad line */
        }
      }
      continue;
    }
    const perClip = parseFindings(value);
    if (perClip) map.set(findingsFileKey(f.name), perClip);
    else addEntries(map, value);
  }
  return map;
}

/** Spans whose text in the reference doesn't match the finding (case-insensitive). */
export function mismatchedSpans(reference: string, findings: Finding[]) {
  let bad = 0;
  for (const f of findings)
    for (const [s, e] of f.spans) if (reference.slice(s, e).toLowerCase() !== f.text.toLowerCase()) bad++;
  return bad;
}

/** Validate untrusted input (API bodies) into findings; throws on a non-list. */
export function cleanFindings(v: unknown): Finding[] {
  if (v == null || v === "") return [];
  const parsed = parseFindings(typeof v === "string" ? JSON.parse(v) : v);
  if (!parsed) throw new Error("findings must be a list of [text, label, [[start, end]]] entries");
  return parsed.slice(0, 2000).map((f) => ({ text: f.text.slice(0, 500), label: f.label.slice(0, 100), spans: f.spans.slice(0, 50) }));
}

export function labelName(label: string) {
  return label.replace(/_/g, " ");
}
