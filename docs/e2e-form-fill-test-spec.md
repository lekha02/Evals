# End-to-end test specification: conversation audio → transcript → structured form

This specification does not depend on any particular stack. It defines the test data, the stages, the test cases, the metrics and the pass criteria for a system that:

1. transcribes a 5–10 minute clinical conversation (consultation, ICU admission, nursing assessment, handover) (speech-to-text, STT), and
2. fills a structured form from that unstructured transcript (text-to-text).

The reference implementation is this repository: Forms → Scenarios → Runs with **Form fill**. Any other system that produces the same artifacts can be scored the same way.

---

## 1. Pipeline

```
 ┌───────────────┐   ┌──────────────────────────┐   ┌──────────┐   ┌──────────────┐   ┌───────────────┐
 │ Form template │──►│ Scenario generator (LLM) │──►│ TTS      │──►│ STT under    │──►│ Form filler   │
 │ fields+intent │   │ transcript + ground truth│   │ (voices) │   │ test         │   │ (LLM)         │
 └───────────────┘   └────────────┬─────────────┘   └──────────┘   └──────┬───────┘   └──────┬────────┘
                                  │ ground truth                          │ hypothesis       │ filled form
                                  ▼                                       ▼                  ▼
                          ┌────────────────────────────────────────────────────────────────────────┐
                          │ Scoring:  ASR (WER, CER) · CTER · judge severity · form fill · attribution │
                          └────────────────────────────────────────────────────────────────────────┘
```

| Stage | Input | Output | Scored by |
|---|---|---|---|
| S0 Generate | form template, scenario parameters | conversation turns, reference transcript, ground truth | generation acceptance checks (TC-GEN) |
| S1 TTS | turns, voice per speaker | one audio file | audio checks (TC-TTS) |
| S2 STT | audio | hypothesis transcript | WER, CER, CTER, LLM judge (TC-ASR) |
| S3 Form fill | transcript, form template | value per field + information outside the form | field statuses, P/R/F1, extras recall (TC-FF) |
| S4 Attribution | S3 on the reference **and** on the hypothesis | ASR-induced vs extraction errors | TC-E2E |

---

## 2. Artifacts

### 2.1 Form template

```json
{
  "name": "OPD consultation note",
  "fields": [
    { "key": "chief_complaint", "label": "Chief complaint", "type": "text", "intent": "Main reason for the visit, in a few words", "required": true },
    { "key": "known_allergies", "label": "Known allergies", "type": "list", "intent": "Drug or food allergies; 'No known allergies' if the patient explicitly denies any" },
    { "key": "smoking_status", "label": "Smoking status", "type": "select", "options": ["never", "former", "current"] },
    { "key": "weight_kg", "label": "Weight (kg)", "type": "number" }
  ]
}
```

- `type` ∈ `text | number | date | boolean | select | multiselect | list`.
- `intent` is the extraction instruction. **If a field has no intent, the form filler uses its label/key.** (`weight_kg` above tests this rule.)
- A value is a string, a string array (`list`, `multiselect`), or `null` when the field is not filled.

### 2.1a Platform form definitions

Real forms (e.g. *Nurse Admission Assessment*, *Intensivist Admission Assessment*) are mapped to the template above like this:

| Definition attribute | Mapping / rule |
|---|---|
| `fieldId` → `key`, `groupLabel` → section | section is shown to the generator and the filler as context |
| `fieldType` `text`, `textarea`, `rich_text` | `text` |
| `number`, `integer_stepper`, `score_slider` | `number`. Value = digits only, in `unit`, within `validationRule` / slider min–max |
| `date`, `time`, `datetime` | `date` / `time` / `datetime`, as said |
| `toggle` | `boolean` ("yes" / "no") |
| `radio`, `dropdown` | `select`. Value = an option **value** (the label may be what is spoken, e.g. "4 — Spontaneous" → `4`) |
| `multi_select` + `optionsSource` | free-text `list` from the catalogue; the options are a per-item qualifier ("Penicillin (Severe)") |
| `helpText`, `placeholder` | extraction instruction when there is no `intent` (with the label) |
| `conditionalVisibility` (`dependsOnFieldId`, `operator`, `value`) | the field may only have a value when the condition holds. Plans that fill it also fill its parent |
| `mandatory` | always in the FILL set |
| `scribeEligible` | test scope option: all fillable fields, or scribe-eligible only (+ the parents of their conditions) |
| `read_only_derived`, `signature` | excluded. Derived values (MAP, BMI, GCS total) are computed from other fields, not dictated |

Extra test cases for these forms:

| ID | Test case | Expected result |
|---|---|---|
| TC-FORM-01 | Option values | select fields are filled with the option value (`"4"`), not the label (`"4 — Spontaneous"`) |
| TC-FORM-02 | Units and ranges | numbers are filled without units and inside min–max. "112 bpm" is graded equal to `112` |
| TC-FORM-03 | Conditional fields | with "No known allergies" = yes, "Additional allergies" stays empty. With Smoking = Never, "Smoking details" stays empty |
| TC-FORM-04 | Derived fields | derived fields (MAP, BMI, GCS total) are never written by the filler |
| TC-FORM-05 | Catalogue multi-selects | each allergen/diagnosis is one item, with its severity/type when spoken |
| TC-FORM-06 | Scribe scope | in scribe-only scope, non-eligible facts that are spoken (e.g. vitals) appear under other information, not in fields |

### 2.2 Scenario fixture (ground truth). One JSON object per conversation.

```json
{
  "fixture_version": 1,
  "id": "…",
  "name": "Fever with productive cough – 34F",
  "form": { "name": "OPD consultation note", "fields": [ … snapshot of the template … ] },
  "conversation": {
    "turns": [ { "speaker": "doctor", "text": "Good morning, what brings you in today?" }, { "speaker": "patient", "text": "…" } ],
    "reference_transcript": "Good morning, what brings you in today?\n…"
  },
  "ground_truth": {
    "fields": [
      { "key": "chief_complaint", "value": "Fever with cough", "evidence": ["I've had fever and a cough"] },
      { "key": "known_allergies", "value": ["Penicillin"], "evidence": ["I'm allergic to penicillin"] },
      { "key": "smoking_status", "value": null, "evidence": [] }
    ],
    "values": { "chief_complaint": "Fever with cough", "known_allergies": ["Penicillin"] },
    "outside_form": [ { "text": "Patient is a school teacher", "category": "occupation" } ],
    "clinical_terms": [ { "text": "Dolo 650", "label": "drugs", "spans": [[412, 420], [1630, 1638]] } ]
  },
  "audio": { "format": "wav pcm_s16le 16000 Hz mono", "duration_sec": 412.6 },
  "generation": { "model": "gpt-4.1", "tts_model": "eleven_multilingual_v2", "case": "fever with cough", "coverage": 0.7, "challenges": ["corrections", "negations"] }
}
```

Rules:
- `reference_transcript` contains **only spoken words**: no speaker labels, no stage directions. It is joined from `turns`.
- `ground_truth.values` is the same data in the shape of a form's `values` object (fieldId → value, filled fields only).
- Every field in the form has exactly one entry in `ground_truth.fields`. `value: null` means **the conversation never mentions this field, and it must stay empty**.
- `clinical_terms[].spans` are character offsets into `reference_transcript`, one span per occurrence.

### 2.3 Form-fill output (system under test)

```json
{
  "fields": [ { "key": "chief_complaint", "value": "Fever and cough", "evidence": "fever and a cough" } ],
  "other_information": [ { "text": "Works as a teacher", "category": "social" } ]
}
```

---

## 3. Stage S0: generate test data

**Procedure** (per scenario)
1. Choose the fields to fill. Always include the `required` fields, then pick randomly from the rest until `round(coverage × field count)` fields are chosen. These are the FILL fields; the rest are DO_NOT_FILL.
2. Ask an LLM (structured output) for: a title, the conversation turns, for each FILL field the final value plus verbatim evidence quotes, N facts that fit no field (`outside_form`), and the clinical terms spoken, each with a label (`clinical_findings, drugs, advices, investigations, diagnosis, vitals, procedures`).
3. Target length = minutes × 140 words (about 11 turns per minute).
4. Locate each clinical term in the reference to build its spans.

| ID | Test case | Expected result |
|---|---|---|
| TC-GEN-01 | Length | reference word count ≥ 70% of target (minutes × 140) |
| TC-GEN-02 | Coverage | every FILL field has a non-empty ground-truth value |
| TC-GEN-03 | Evidence is verbatim | every evidence quote appears in the reference transcript (case/punctuation-insensitive) |
| TC-GEN-04 | Unfilled fields really unmentioned | a reviewer (or a second LLM pass) finds no mention of any DO_NOT_FILL field |
| TC-GEN-05 | Extras present | exactly N `outside_form` facts, each stated in the conversation and fitting no field |
| TC-GEN-06 | Clinical terms locatable | every clinical term has ≥ 1 span; `reference[s:e]` equals the term (case-insensitive) |
| TC-GEN-07 | Spoken text only | turns contain no speaker names, brackets, markdown or stage directions |
| TC-GEN-08 | Diversity | across a batch, case types (presenting complaints) differ |

**Alternative: provided transcripts.** Instead of generating, use real or hand-written transcripts. Ground truth is then an annotation of the transcript (by an LLM, a human, or an LLM corrected by a human). Human-supplied values always override the LLM's. TC-GEN-03, 06 and 07 still apply. TC-GEN-01, 02, 04, 05 and 08 don't, because nothing was planned. An LLM-only annotation must be reviewed before its scores are reported, since the same kind of model also does the form fill being tested.

If TC-GEN-02, 03 or 06 fails, mark the scenario for review. Do **not** silently score against unverified ground truth.

---

## 4. Stage S1: text-to-speech

**Procedure:** synthesize each turn with its speaker's voice. Speakers are numbered by first appearance (Speaker 1, 2, …), and each number has its own voice. Send the neighbouring turns as context for natural prosody. Concatenate the turns with a 300–400 ms pause between them into one 16 kHz mono 16-bit WAV.

| ID | Test case | Expected result |
|---|---|---|
| TC-TTS-01 | Duration | 5–10 min for a 5–10 min target (± 20%) |
| TC-TTS-02 | Voices | each person (Speaker 1, 2, … by first appearance) has a distinct voice; at most as many people as voices |
| TC-TTS-03 | Format | valid WAV header; 16 kHz, mono, 16-bit; duration from header = samples ÷ 16000 |
| TC-TTS-04 | Size limits | ≤ 25 MB (most STT APIs reject larger uploads); 10 min ≈ 19 MB |
| TC-TTS-05 | Fidelity (optional) | a strong reference STT model transcribes the audio with WER ≤ 5% vs the reference. Higher means the TTS mispronounced something, so fix the audio before blaming the STT under test |

---

## 5. Stage S2: STT (ASR) evaluation

**Procedure:** send the audio to each STT model under test and collect the hypothesis.

Normalize both texts the same way (Whisper `EnglishTextNormalizer`: lower-case, punctuation removed, numbers and spellings standardized).

| ID | Test case | Metric | Expected result |
|---|---|---|---|
| TC-ASR-01 | Long-audio handling | completed request, non-empty hypothesis covering the whole conversation (last turn present) | no truncation, no timeout |
| TC-ASR-02 | Word accuracy | **WER** = (S + D + I) ÷ reference words, corpus-level | ≤ threshold (see §9) |
| TC-ASR-03 | Character accuracy | **CER**, same formula over characters | reported |
| TC-ASR-04 | Clinical terms | **CTER** = clinical-term occurrences not transcribed exactly ÷ all occurrences; a term is an error unless all of its words match with nothing inserted inside it. Report it overall and per label | ≤ threshold |
| TC-ASR-05 | Clinical severity | LLM judge labels each error span `not_an_error / minor / major / critical` and gives a 0–100 meaning score | **0 critical errors** on drug, dose, negation, laterality and number |
| TC-ASR-06 | Speed | RTFx = audio seconds ÷ processing seconds | reported |

---

## 6. Stage S3: form fill (unstructured → structured)

**Procedure:** give the form filler the transcript (no speaker labels) and the form, with each field's intent or, if it has none, its label. Run it **twice**: on the reference transcript (the *reference fill*) and on each STT hypothesis.

**Grading per field**

| Ground truth | Filled value | Status | Score |
|---|---|---|---|
| null | empty | `correct_empty` | 1 |
| null | value | `hallucinated` | 0 |
| value | empty | `missed` | 0 |
| value | value, equal after normalization (case, punctuation, list order) | `correct` | 1 |
| value | value, not equal → semantic grader | `correct` / `partial` / `incorrect` | 1 / 0.5 / 0 |

The semantic grader treats formatting, synonyms, abbreviations and unit spelling as equal. A different number, dose, drug, side or date, or a flipped negation, is `incorrect`. Missing part of a list, or a drug without its duration, is `partial`.

**Outputs per transcript** (the lists you asked for)
- **Filled**: field keys with a value
- **Not filled**: field keys left empty
- **Other information**: facts the filler found that fit no field
- **Extras captured**: for each ground-truth `outside_form` fact, whether the filler reported it (anywhere)

| ID | Test case | Expected result |
|---|---|---|
| TC-FF-01 | Intent-driven extraction | fields with an intent follow it (e.g. allergies: "No known allergies" when the patient denies any) |
| TC-FF-02 | No-intent fallback | fields without an intent are still filled correctly from their label |
| TC-FF-03 | Unmentioned fields stay empty | hallucinated = 0 on the reference fill |
| TC-FF-04 | Corrections | when the patient corrects a fact, the final value is used |
| TC-FF-05 | Negations | "no chest pain" never becomes "chest pain" |
| TC-FF-06 | select / boolean | value is one of the options / "yes" or "no" |
| TC-FF-07 | Lists | one item per entry (one drug per item with dose, frequency and duration) |
| TC-FF-08 | Information outside the form | extras recall ≥ threshold; other_information contains no small talk |
| TC-FF-09 | Reference-fill quality gate | reference-fill accuracy ≥ threshold. If it fails, fix the prompt, model or form intents **before** comparing STT models |

---

## 7. Stage S4: attribution and end-to-end

| ID | Test case | Expected result |
|---|---|---|
| TC-E2E-01 | ASR-induced errors | for each STT model, list the fields where score(reference fill) > score(hypothesis). These errors are caused by transcription |
| TC-E2E-02 | Extraction errors | fields wrong on the reference fill are form-filler errors, independent of STT |
| TC-E2E-03 | Clinical-term link | for each ASR-induced field, check whether one of its clinical terms is in the CTER misses: this explains the failure |
| TC-E2E-04 | Overall | per STT model: WER, CTER, critical judge errors, form-fill accuracy/F1, ASR-induced count all within thresholds |
| TC-E2E-05 | Repeatability | re-running S3 on the same transcript (temperature 0) changes ≤ 1 field status per scenario |

---

## 8. Scenario catalogue

Generate at least one scenario for each row. Combinations are fine.

| # | Scenario | What it tests |
|---|---|---|
| 1 | Routine visit, 70% coverage | baseline |
| 2 | 100% coverage | recall ceiling; no field left empty |
| 3 | 30% coverage | hallucination: most fields must stay empty |
| 4 | Self-corrections ("three days… no, five days") | final value is used (TC-FF-04) |
| 5 | Many negatives | negation handling in both STT and form fill |
| 6 | Numbers-heavy (vitals, doses, lab values) | number/unit errors: CTER `vitals`, `drugs` |
| 7 | Sound-alike drugs, brand and generic | drug-name CTER and critical judge errors |
| 8 | Attendant answers for the patient | three speakers; attribution of facts |
| 9 | Small talk and filler | other_information must exclude it |
| 10 | 10-minute consultation | long-audio handling, truncation (TC-ASR-01) |
| 11 | Form with fields that have no intent | label fallback (TC-FF-02) |
| 12 | Accent / code-mixed phrases (writer instructions) | STT robustness |

---

## 9. Metrics and suggested thresholds

The thresholds are **starting points**. Calibrate them on your first batch (use the reference row as the ceiling).

| Metric | Formula | Suggested pass |
|---|---|---|
| WER | Σ(S+D+I) ÷ Σ reference words | ≤ 10% |
| CTER | Σ term errors ÷ Σ term occurrences | ≤ 5% |
| Critical judge errors | count | 0 |
| Form-fill accuracy | mean field score over all fields | reference fill ≥ 95%, STT ≥ 90% |
| Precision | Σ score(filled ∩ expected) ÷ #filled | ≥ 90% |
| Recall | Σ score(expected) ÷ #expected | ≥ 90% |
| F1 | 2PR ÷ (P+R) | ≥ 90% |
| Hallucinated fields | count | 0 on the reference fill; ≤ 1 per 10 scenarios on STT |
| ASR-induced field errors | Σ fields where reference-fill score > STT score | ≤ 1 per scenario |
| Extras recall | captured ÷ ground-truth extras | ≥ 80% |

All rates are **micro-averaged** across scenarios (sum numerators and denominators), not averages of per-scenario rates.

---

## 10. Report format

One table per run, one row per transcript source:

| Source | WER | CTER | Crit | FF acc | P | R | F1 | Missed | Halluc. | ASR-induced | Extras |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Reference transcript | — | — | — | 97% | 98% | 96% | 97% | 1 | 0 | — | 90% |
| STT model A | 8.1% | 4.0% | 0 | 92% | 94% | 90% | 92% | 3 | 0 | 4 | 85% |

Per scenario: a field × source grid of statuses, plus the Filled / Not filled / Other information lists for each source. Per field: a CSV row with `sample, scenario, source, field, status, score, expected, predicted, evidence, note, asr_induced`.

---

## 11. Worked example (one field)

- Form field: `known_allergies` (list), intent *"Drug or food allergies; 'No known allergies' if the patient denies any"*.
- Conversation: *"…any allergies? — Yes, penicillin gives me a rash. Nothing else."*
- Ground truth: `["Penicillin"]`.
- STT A hears *"pencil in gives me a rash"* → CTER miss on `penicillin` (drugs) → form fill on STT A: `missed` (score 0); reference fill: `correct` (score 1).
- Result: one **ASR-induced** error on `known_allergies`, explained by a `drugs` CTER miss (TC-E2E-03), and the judge labels the span `critical` (drug).
