/**
 * Parse a user-provided conversation transcript into speaker turns. Pure TS: runs in the browser too.
 *
 * Accepted:
 *   Doctor: Good morning…            any label: Doctor, Dr Mehta, Nurse Priya, Patient, Wife, Speaker 1…
 *                                    Labels are kept as written; each distinct label is one person, numbered
 *                                    Speaker 1, 2, … by first appearance (that number picks the voice).
 *   [00:01:23] Patient: …            leading timestamps are dropped
 *   lines without a label            continue the previous turn; with no labels at all, each paragraph is one
 *                                    turn, all read by Speaker 1
 *   JSON: [{ "speaker", "text" }] or { "turns": [...] } or { "transcript" | "text": "..." }
 *
 * Speaker labels are not spoken, so they never end up in the reference transcript.
 */

export type Turn = { speaker: string; text: string };
const LINE_RE = /^\s*(?:\[?\(?\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?\)?\]?\s*[-–]?\s*)?\**\[?([A-Za-z][A-Za-z0-9 .'_-]{0,40}?)\]?\**\s*[:：]\s*(.*)$/;


/** label (lower-case) → "Speaker N", by first appearance. */
function numberSpeakers(turns: Turn[]) {
  const speakers: Record<string, string> = {};
  for (const t of turns) {
    const k = t.speaker.toLowerCase();
    if (!speakers[k]) speakers[k] = `Speaker ${Object.keys(speakers).length + 1}`;
  }
  return speakers;
}

const cleanLabel = (l: string) => l.replace(/[*[\]]/g, "").replace(/\s+/g, " ").trim();

export function parseTranscript(input: string | unknown): { turns: Turn[]; labelled: boolean; speakers: Record<string, string> } {
  if (typeof input !== "string") return fromJson(input);
  const t = input.trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    try {
      return fromJson(JSON.parse(t));
    } catch {
      /* not JSON: parse as text */
    }
  }
  const turns: Turn[] = [];
  let labelled = false;
  for (const raw of t.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(LINE_RE);
    if (m && m[2].trim() && m[1].trim().split(/\s+/).length <= 4) {
      labelled = true;
      turns.push({ speaker: cleanLabel(m[1]), text: m[2].trim() });
    } else if (labelled && turns.length) {
      turns[turns.length - 1].text += " " + line.replace(/^\s*\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s*/, "");
    } else turns.push({ speaker: "Speaker 1", text: line });
  }
  const out = clean(turns);
  return { turns: out, labelled, speakers: numberSpeakers(out) };
}

function fromJson(v: unknown): { turns: Turn[]; labelled: boolean; speakers: Record<string, string> } {
  const o = v as Record<string, unknown> | unknown[];
  const list = Array.isArray(o) ? o : Array.isArray((o as Record<string, unknown>)?.turns) ? ((o as Record<string, unknown>).turns as unknown[]) : null;
  if (list) {
    const turns = clean(
      list
        .map((x) => x as Record<string, unknown>)
        .map((x) => ({ speaker: cleanLabel(String(x.speaker ?? x.role ?? x.name ?? "Speaker 1")) || "Speaker 1", text: String(x.text ?? x.content ?? x.utterance ?? "") }))
    );
    return { turns, labelled: true, speakers: numberSpeakers(turns) };
  }
  const text = (o as Record<string, unknown>)?.transcript ?? (o as Record<string, unknown>)?.text ?? (o as Record<string, unknown>)?.conversation;
  if (typeof text === "string") return parseTranscript(text);
  throw new Error('Unrecognized JSON transcript: use [{ "speaker", "text" }], { "turns": [...] } or { "transcript": "..." }');
}

function clean(turns: Turn[]) {
  return turns.map((t) => ({ speaker: t.speaker, text: t.text.replace(/\s+/g, " ").trim() })).filter((t) => t.text);
}

/** Ground-truth values that came with a transcript file: { values } / { expected } / { ground_truth: { values } }. */
export function valuesFromJson(v: unknown): Record<string, unknown> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const gt = o.ground_truth as Record<string, unknown> | undefined;
  const vals = o.values ?? o.expected ?? gt?.values;
  return vals && typeof vals === "object" && !Array.isArray(vals) ? (vals as Record<string, unknown>) : undefined;
}
