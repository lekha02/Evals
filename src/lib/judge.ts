/**
 * LLM-as-a-judge error detection on top of the jiwer scores.
 *
 * jiwer counts every word difference as an error. The judge looks at each difference (grouped
 * into spans of adjacent edits, using the same normalized text the WER came from) and decides
 * whether it is a real error and how much it matters:
 *
 *   not_an_error  same meaning / equivalent form (spelling variant, number format, filler, split word…)
 *   minor         wrong word but meaning still clear, no clinical impact
 *   major         meaning changed or information lost
 *   critical      clinically dangerous: wrong drug, dose, number, negation, laterality, diagnosis…
 *
 * Per result it stores a 0–100 meaning-fidelity score and the labelled spans. jWER ("judged WER")
 * = edits in spans the judge calls real errors (minor+) ÷ reference words — i.e. WER without the
 * differences the judge says don't matter.
 *
 * Env: JUDGE_API_KEY (falls back to OPENAI_API_KEY), JUDGE_MODEL, JUDGE_BASE_URL, JUDGE_CONCURRENCY.
 */
import { Types } from "mongoose";
import { pool } from "./pool";
import { Result, Run } from "./schemas";
import { align } from "./wer";
import type { MissedTerm } from "./wer";
import { hold, release } from "./liveness";

export const SEVERITIES = ["not_an_error", "minor", "major", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const CATEGORIES = [
  "formatting_or_normalization",
  "spelling_variant",
  "filler_or_disfluency",
  "word_substitution",
  "omission",
  "insertion_or_hallucination",
  "medical_term",
  "drug_or_dosage",
  "number_or_unit",
  "negation_or_polarity",
  "name_or_entity",
  "other",
] as const;

export type JudgedError = {
  ref: string;
  hyp: string;
  edits: number; // word edits jiwer counted in this span
  severity: Severity;
  category: string;
  explanation: string;
};

export type JudgeResult = {
  model: string;
  score: number; // 0–100 meaning fidelity
  meaningPreserved: boolean;
  summary: string;
  errors: JudgedError[]; // one per alignment span (including not_an_error ones)
  missedByWer: { text: string; severity: Severity; category: string; explanation: string }[];
  judgedEdits: number; // edits in spans with severity minor/major/critical
  minor: number;
  major: number;
  critical: number;
  notAnError: number;
  at: Date;
};

const MODEL = () => process.env.JUDGE_MODEL || "gpt-4.1-mini";
const BASE = () => (process.env.JUDGE_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
const KEY = () => process.env.JUDGE_API_KEY || process.env.OPENAI_API_KEY || "";
const CONCURRENCY = () => Math.max(1, Number(process.env.JUDGE_CONCURRENCY) || 4);
const TIMEOUT_MS = 5 * 60_000;

export function judgeConfigError() {
  return KEY() ? null : "LLM judge needs an OpenAI key: set OPENAI_API_KEY (or JUDGE_API_KEY) in .env and restart the server.";
}

type Span = { id: number; ref: string; hyp: string; edits: number; context: string };

/** Group the word alignment of normalized ref/hyp into spans of adjacent edits, with a bit of context. */
export function errorSpans(normRef: string, normHyp: string, ctx = 4): Span[] {
  const ops = align(normRef ? normRef.split(" ") : [], normHyp ? normHyp.split(" ") : []);
  const spans: Span[] = [];
  let i = 0;
  let refPos = 0; // index in ref tokens
  const refTokens = normRef ? normRef.split(" ") : [];
  while (i < ops.length) {
    if (ops[i].op === "eq") {
      refPos++;
      i++;
      continue;
    }
    const start = refPos;
    const ref: string[] = [];
    const hyp: string[] = [];
    let edits = 0;
    while (i < ops.length && ops[i].op !== "eq") {
      const o = ops[i++];
      edits++;
      if (o.ref != null) {
        ref.push(o.ref);
        refPos++;
      }
      if (o.hyp != null) hyp.push(o.hyp);
    }
    const before = refTokens.slice(Math.max(0, start - ctx), start).join(" ");
    const after = refTokens.slice(refPos, refPos + ctx).join(" ");
    spans.push({
      id: spans.length + 1,
      ref: ref.join(" "),
      hyp: hyp.join(" "),
      edits,
      context: `${before} [[${ref.join(" ") || "∅"}]] ${after}`.trim(),
    });
  }
  return spans;
}

const SYSTEM = `You are an expert reviewer of speech-to-text (ASR) transcripts, including clinical/medical dictation and doctor–patient conversations.
You get a reference transcript (ground truth), the ASR hypothesis, and the list of word-level differences that WER (jiwer, after Whisper text normalization) counted as errors.
For EVERY difference, decide whether it is a real transcription error and how severe it is:
- not_an_error: same meaning or an acceptable equivalent form — spelling/British-American variants, number/date/unit formatting ("ten" vs "10", "mg" vs "milligrams"), contractions, fillers/disfluencies (um, uh, repeated words), compound words split or joined ("follow up" vs "followup"), punctuation artifacts, or a reference typo the hypothesis got right.
- minor: a wrong word, but the intended meaning is still clear and nothing clinically relevant changes.
- major: the meaning changes or information is lost or invented, but it is not clinically dangerous.
- critical: could cause clinical harm or a wrong record — wrong drug/drug name, dose, frequency, route, number or unit; negation/polarity flipped ("no fever" vs "fever"); wrong laterality, body part, diagnosis, allergy, test result, or patient identity.
Pick the single best category for each difference. Keep each explanation under 20 words.
Also list in missed_by_wer any meaning-changing problems you can see when comparing the raw texts that are NOT covered by the listed differences (often empty).
Finally give score: 0–100 for how faithfully the hypothesis preserves the reference's meaning (100 = no meaningful difference; heavily penalise critical errors), meaning_preserved (true if a reader would get the same clinical/semantic content), and a one- or two-sentence summary.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["spans", "missed_by_wer", "score", "meaning_preserved", "summary"],
  properties: {
    spans: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "severity", "category", "explanation"],
        properties: {
          id: { type: "integer" },
          severity: { type: "string", enum: SEVERITIES },
          category: { type: "string", enum: CATEGORIES },
          explanation: { type: "string" },
        },
      },
    },
    missed_by_wer: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "severity", "category", "explanation"],
        properties: {
          text: { type: "string" },
          severity: { type: "string", enum: SEVERITIES },
          category: { type: "string", enum: CATEGORIES },
          explanation: { type: "string" },
        },
      },
    },
    score: { type: "integer" },
    meaning_preserved: { type: "boolean" },
    summary: { type: "string" },
  },
};

type LlmOut = {
  spans: { id: number; severity: Severity; category: string; explanation: string }[];
  missed_by_wer: { text: string; severity: Severity; category: string; explanation: string }[];
  score: number;
  meaning_preserved: boolean;
  summary: string;
};

async function chat(user: string): Promise<LlmOut> {
  const body = {
    model: MODEL(),
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: user },
    ],
    response_format: { type: "json_schema", json_schema: { name: "asr_judgement", strict: true, schema: SCHEMA } },
  };
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    try {
      const res = await fetch(`${BASE()}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY()}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        const hint = text.includes("DeploymentNotFound")
          ? ` — On Azure OpenAI, JUDGE_MODEL must be your deployment name (from Azure AI Foundry → Deployments), not the model name. Currently JUDGE_MODEL=${MODEL()}.`
          : "";
        const err = new Error(`Judge HTTP ${res.status}: ${text.slice(0, 400)}${hint}`);
        if (res.status === 429 || res.status >= 500) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      const msg = JSON.parse(text).choices?.[0]?.message;
      if (msg?.refusal) throw new Error(`Judge refused: ${msg.refusal}`);
      return JSON.parse(msg?.content ?? "") as LlmOut;
    } catch (e) {
      lastErr = e;
      if ((e as Error).message?.startsWith("Judge HTTP 4")) throw e;
    }
  }
  throw lastErr;
}

/** Judge one transcription. `missedTerms` (from CTER) are passed as hints. */
export async function judgeOne(input: {
  reference: string;
  hypothesis: string;
  normReference: string;
  normHypothesis: string;
  wer?: number | null;
  missedTerms?: MissedTerm[];
}): Promise<JudgeResult> {
  const spans = errorSpans(input.normReference, input.normHypothesis);
  const base = { model: MODEL(), at: new Date() };
  if (!spans.length) {
    // Exact match after normalization: nothing for the judge to look at.
    return { ...base, score: 100, meaningPreserved: true, summary: "Matches the reference after normalization.", errors: [], missedByWer: [], judgedEdits: 0, minor: 0, major: 0, critical: 0, notAnError: 0 };
  }
  const terms = (input.missedTerms ?? [])
    .map((t) => (typeof t === "string" ? t : `${t.text} (${t.label}) → ${t.heard ? `"${t.heard}"` : "missing"}`))
    .join("; ");
  const user = [
    `REFERENCE (raw):\n${input.reference}`,
    `HYPOTHESIS (raw):\n${input.hypothesis}`,
    `WER: ${input.wer == null ? "n/a" : (input.wer * 100).toFixed(2) + "%"}`,
    terms ? `Annotated clinical terms the ASR got wrong: ${terms}` : "",
    `DIFFERENCES (normalized text; [[…]] marks the reference words in context; ∅ = nothing):\n` +
      spans.map((s) => `#${s.id}: ref="${s.ref || "∅"}" hyp="${s.hyp || "∅"}" context: ${s.context}`).join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");

  const out = await chat(user);
  const byId = new Map(out.spans.map((s) => [s.id, s]));
  const errors: JudgedError[] = spans.map((s) => {
    const j = byId.get(s.id);
    return {
      ref: s.ref,
      hyp: s.hyp,
      edits: s.edits,
      // If the judge skipped a span, keep jiwer's verdict (an error) at the lowest severity.
      severity: j && SEVERITIES.includes(j.severity) ? j.severity : "minor",
      category: j?.category ?? "other",
      explanation: j?.explanation ?? "(not judged)",
    };
  });
  const count = (sev: Severity) => errors.filter((e) => e.severity === sev).length;
  return {
    ...base,
    score: Math.max(0, Math.min(100, Math.round(out.score))),
    meaningPreserved: !!out.meaning_preserved,
    summary: out.summary,
    errors,
    missedByWer: (out.missed_by_wer ?? []).filter((m) => m.severity !== "not_an_error"),
    judgedEdits: errors.filter((e) => e.severity !== "not_an_error").reduce((a, e) => a + e.edits, 0),
    minor: count("minor"),
    major: count("major"),
    critical: count("critical"),
    notAnError: count("not_an_error"),
  };
}

/** In-process registry of runs currently being judged. */
const g = globalThis as unknown as { __activeJudges?: Set<string> };
const activeJudges: Set<string> = (g.__activeJudges ??= new Set());
export const isJudging = (runId: string) => activeJudges.has(runId);

/**
 * Judge every scored result of a run that has a reference. `force` re-judges results that
 * already have a judgement. Progress goes to run.judgeDone / judgeTotal.
 */
export async function judgeRun(runId: string, { force = false } = {}) {
  const cfgErr = judgeConfigError();
  if (cfgErr) throw new Error(cfgErr);
  if (activeJudges.has(runId)) return;
  activeJudges.add(runId);
  hold(runId);
  try {
    const filter: Record<string, unknown> = { runId: new Types.ObjectId(runId), error: "", refWords: { $gt: 0 } };
    if (!force) filter["judge.score"] = { $exists: false };
    const todo = await Result.find(filter, { reference: 1, hypothesis: 1, normReference: 1, normHypothesis: 1, wer: 1, missedTerms: 1 }).lean();
    await Run.updateOne({ _id: runId }, { judgeStatus: "running", judgeDone: 0, judgeTotal: todo.length, judgeFailed: 0, judgeError: "" });
    let firstErr = "";
    await pool(todo, CONCURRENCY(), async (r) => {
      try {
        const j = await judgeOne({
          reference: r.reference ?? "",
          hypothesis: r.hypothesis ?? "",
          normReference: r.normReference ?? "",
          normHypothesis: r.normHypothesis ?? "",
          wer: r.wer,
          missedTerms: r.missedTerms as MissedTerm[] | undefined,
        });
        await Result.updateOne({ _id: r._id }, { $set: { judge: j, judgeError: "" } });
        await Run.updateOne({ _id: runId }, { $inc: { judgeDone: 1 } });
      } catch (e) {
        const msg = String((e as Error)?.message || e).slice(0, 1000);
        firstErr ||= msg;
        await Result.updateOne({ _id: r._id }, { $set: { judgeError: msg } });
        await Run.updateOne({ _id: runId }, { $inc: { judgeDone: 1, judgeFailed: 1 } });
      }
    });
    const final = await Run.findById(runId, { judgeFailed: 1 }).lean();
    const failed = final?.judgeFailed ?? 0;
    await Run.updateOne(
      { _id: runId },
      {
        judgeStatus: failed && failed === todo.length ? "failed" : "done",
        judgeError: failed ? `LLM judge failed on ${failed} of ${todo.length} transcript(s). First error: ${firstErr}` : "",
      }
    );
  } finally {
    activeJudges.delete(runId);
    release(runId);
  }
}
