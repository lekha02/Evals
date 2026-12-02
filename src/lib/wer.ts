/**
 * Word alignment for the run detail diff view, plus the per-sample score shape.
 * Scoring itself is done by scripts/score.py (see src/lib/scorer.ts).
 */

export type AlignOp = { op: "eq" | "sub" | "del" | "ins"; ref?: string; hyp?: string };

/** Levenshtein alignment over tokens, returning the edit script. */
export function align(ref: string[], hyp: string[]): AlignOp[] {
  const n = ref.length;
  const m = hyp.length;
  const d: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 0; i <= n; i++) d[i][0] = i;
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j - 1] + cost, d[i - 1][j] + 1, d[i][j - 1] + 1);
    }
  }
  const ops: AlignOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      ops.push({ op: ref[i - 1] === hyp[j - 1] ? "eq" : "sub", ref: ref[i - 1], hyp: hyp[j - 1] });
      i--;
      j--;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) {
      ops.push({ op: "del", ref: ref[i - 1] });
      i--;
    } else {
      ops.push({ op: "ins", hyp: hyp[j - 1] });
      j--;
    }
  }
  return ops.reverse();
}

/** Per-sample scores produced by scripts/score.py. */
export type SampleScore = {
  normReference: string;
  normHypothesis: string;
  wer: number;
  cer: number;
  substitutions: number;
  deletions: number;
  insertions: number;
  refWords: number;
  refChars: number;
  charErrors: number;
  termCount: number;
  termErrors: number;
  /** heard = what the model wrote for the term ("" if dropped). Older results hold plain strings. */
  missedTerms: MissedTerm[];
  termByLabel: { label: string; count: number; errors: number }[];
};

export type MissedTerm = string | { text: string; label: string; heard?: string };
