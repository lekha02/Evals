#!/usr/bin/env python3
"""
Leaderboard-style scorer used for every run (called from src/lib/scorer.ts).

English text uses the same normalizer as the Open ASR Leaderboard (Whisper's
EnglishTextNormalizer). Text containing other scripts (Hindi, Hinglish, …) uses a
script-safe normalizer instead. WER/CER are computed with jiwer.

Clinical term error rate (CTER): each pair can carry annotated "findings"
({text, label, spans: [[start, end]]}, char offsets into the raw reference). Each finding
is mapped to words in the normalized reference and checked against the word alignment.
An occurrence counts as an error unless every one of its words is matched exactly and
nothing is inserted inside it. For each miss, "heard" is what the model wrote there
("" if it dropped the term). CTER = term errors / term occurrences, also per label
(clinical_findings, drugs, advices, …).

  pip install -r scripts/requirements.txt

stdin : {"pairs": [{"id", "ref", "hyp", "findings"?: [{"text", "label", "spans"}]}, ...]}
stdout: {"results": [{"id", "normReference", "normHypothesis", "wer", "cer",
                      "substitutions", "deletions", "insertions", "refWords",
                      "refChars", "charErrors", "termCount", "termErrors",
                      "missedTerms": [{"text", "label", "heard"}],
                      "termByLabel": [{"label", "count", "errors"}]}]}
"""
import json
import re
import sys
import unicodedata

import jiwer
from whisper_normalizer.english import EnglishTextNormalizer

english_normalizer = EnglishTextNormalizer()
FILLERS = re.compile(r"\b(hmm|mm|mhm|mmm|uh|um)\b")


def is_latin_only(text: str) -> bool:
    """True if every letter is Latin (ASCII or accented Latin)."""
    return all(not ch.isalpha() or "LATIN" in unicodedata.name(ch, "") for ch in text)


def multilingual_normalizer(text: str) -> str:
    """Script-safe: lowercase, drop [tags]/(tags), punctuation and symbols; KEEP combining
    marks (Indic vowel signs). Whisper's normalizers delete them and break words apart."""
    text = unicodedata.normalize("NFKC", text).lower()
    text = re.sub(r"[<\[][^>\]]*[>\]]", " ", text)
    text = re.sub(r"\([^)]*\)", " ", text)
    text = "".join(" " if unicodedata.category(c)[0] in "PS" else c for c in text)
    text = FILLERS.sub(" ", text)
    return re.sub(r"\s+", " ", text).strip()


def normalize_pair(ref: str, hyp: str):
    """English text → leaderboard EnglishTextNormalizer (numbers, spellings…).
    Anything with non-Latin script (Hindi, code-mixed Hinglish…) → multilingual normalizer.
    Both sides always use the same normalizer."""
    if is_latin_only(ref + hyp):
        return english_normalizer(ref).strip(), english_normalizer(hyp).strip()
    return multilingual_normalizer(ref), multilingual_normalizer(hyp)


def locate_findings(ref_raw, ref_tokens, findings, normalize):
    """Map annotated findings (char spans in the raw reference) to token ranges in the
    normalized reference. Each span is located by normalizing the text before it; if the
    tokens there don't match the finding (offsets off, or normalization shifted words), the
    nearest unused occurrence of the finding's text is used. Unlocatable findings are skipped."""
    found, used = [], set()

    def search(toks, near):
        n = len(toks)
        starts = [i for i in range(len(ref_tokens) - n + 1) if tuple(ref_tokens[i : i + n]) == toks and (i, n) not in used]
        return min(starts, key=lambda i: abs(i - near)) if starts else None

    for f in findings or []:
        text, label = (f.get("text") or "").strip(), (f.get("label") or "clinical_findings").strip()
        toks = tuple(normalize(text).split())
        if not toks:
            continue
        spans = [sp for sp in f.get("spans") or [] if isinstance(sp, (list, tuple)) and len(sp) >= 2] or [None]
        for sp in spans:
            near = len(normalize(ref_raw[: int(sp[0])]).split()) if sp else 0
            start = near if tuple(ref_tokens[near : near + len(toks)]) == toks and (near, len(toks)) not in used else search(toks, near)
            if start is None:
                continue
            used.add((start, len(toks)))
            found.append((start, len(toks), text, label))
    return found


def term_errors(ref_tokens, hyp_tokens, alignment, occurrences):
    """(occurrences, errors, missed [{text, label, heard}], per-label stats) for clinical terms."""
    if not occurrences:
        return 0, 0, [], []
    ok = [False] * len(ref_tokens)
    hyp_at = {}  # ref index -> hyp index, for equal/substitute
    inserts = {}  # ref position -> hyp indices inserted right before it
    for chunk in alignment or []:
        if chunk.type in ("equal", "substitute"):
            for k in range(chunk.ref_start_idx, chunk.ref_end_idx):
                ok[k] = chunk.type == "equal"
                hyp_at[k] = chunk.hyp_start_idx + (k - chunk.ref_start_idx)
        elif chunk.type == "insert":
            inserts[chunk.ref_start_idx] = list(range(chunk.hyp_start_idx, chunk.hyp_end_idx))
    missed, by_label = [], {}
    for start, n, text, label in occurrences:
        end = start + n
        hit = all(ok[start:end]) and not any(k in inserts for k in range(start + 1, end))
        stats = by_label.setdefault(label, {"label": label, "count": 0, "errors": 0})
        stats["count"] += 1
        if hit:
            continue
        stats["errors"] += 1
        # What the model wrote for this term: aligned words, words inserted inside it, and
        # words inserted right at its edges when the edge word itself is wrong ("met formin").
        idx = [hyp_at[k] for k in range(start, end) if k in hyp_at]
        for k in range(start + 1, end):
            idx += inserts.get(k, [])
        if not ok[start]:
            idx += inserts.get(start, [])
        if not ok[end - 1]:
            idx += inserts.get(end, [])
        heard = " ".join(hyp_tokens[i] for i in sorted(set(idx)))
        missed.append({"text": text, "label": label, "heard": heard})
    return len(occurrences), len(missed), missed, list(by_label.values())


def score(ref: str, hyp: str, findings=None) -> dict:
    """findings: annotated clinical entities in this reference (for CTER)."""
    r, h = normalize_pair(ref or "", hyp or "")
    out = {
        "normReference": r,
        "normHypothesis": h,
        "refWords": len(r.split()),
        "refChars": len(r),
        "termCount": 0,
        "termErrors": 0,
        "missedTerms": [],
        "termByLabel": [],
    }
    if not r:
        bad = 1.0 if h else 0.0
        out.update(wer=bad, cer=bad, substitutions=0, deletions=0, insertions=len(h.split()), charErrors=len(h))
        return out
    w = jiwer.process_words(r, h)
    c = jiwer.process_characters(r, h)
    ref_tokens = r.split()
    occurrences = []
    if findings:
        english = is_latin_only((ref or "") + (hyp or ""))
        normalize = (lambda t: english_normalizer(t).strip()) if english else multilingual_normalizer
        occurrences = locate_findings(ref or "", ref_tokens, findings, normalize)
    count, errors, missed, by_label = term_errors(ref_tokens, h.split(), w.alignments[0], occurrences)
    out.update(termCount=count, termErrors=errors, missedTerms=missed, termByLabel=by_label)
    out.update(
        wer=w.wer,
        cer=c.cer,
        substitutions=w.substitutions,
        deletions=w.deletions,
        insertions=w.insertions,
        charErrors=c.substitutions + c.deletions + c.insertions,
    )
    return out


def main():
    payload = json.load(sys.stdin)
    results = [
        {"id": p["id"], **score(p.get("ref", ""), p.get("hyp", ""), p.get("findings"))}
        for p in payload["pairs"]
    ]
    json.dump({"results": results}, sys.stdout)


if __name__ == "__main__":
    main()
