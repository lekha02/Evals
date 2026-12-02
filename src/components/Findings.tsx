"use client";

import { labelName, mismatchedSpans, type Finding } from "@/lib/findings";
import { cx } from "./ui";

const TONES = [
  "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200",
  "bg-violet-100 text-violet-800 dark:bg-violet-900/50 dark:text-violet-200",
  "bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-200",
  "bg-orange-100 text-orange-800 dark:bg-orange-900/50 dark:text-orange-200",
  "bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200",
];
const KNOWN: Record<string, number> = { clinical_findings: 0, drugs: 1, advices: 2 };

export function labelTone(label: string) {
  const i = KNOWN[label] ?? 3 + ([...label].reduce((a, c) => a + c.charCodeAt(0), 0) % 2);
  return TONES[i];
}

/** Findings as label-coloured chips, with a warning when spans don't match the reference. */
export function FindingChips({ findings, reference }: { findings?: Finding[] | null; reference?: string }) {
  if (!findings?.length) return null;
  const bad = reference != null ? mismatchedSpans(reference, findings) : 0;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {findings.map((f, i) => (
        <span key={i} title={`${labelName(f.label)}${f.spans.length ? ` · chars ${f.spans.map((s) => s.join("–")).join(", ")}` : ""}`} className={cx("rounded px-1.5 py-0.5 text-xs", labelTone(f.label))}>
          {f.text}
        </span>
      ))}
      {bad > 0 && (
        <span className="text-xs text-amber-600" title="The text at these character offsets differs from the finding. Scoring falls back to searching for the finding's text.">
          ⚠ {bad} span{bad === 1 ? "" : "s"} don&apos;t match the reference
        </span>
      )}
    </div>
  );
}
