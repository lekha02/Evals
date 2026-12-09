---
name: clinical-form-fill
description: Fill a structured clinical form from the transcript of a clinical conversation (consultation, ICU or ward admission, nursing assessment, handover), with every value grounded in a verbatim quote and nothing inferred or invented. Use when extracting form-field values from a possibly speech-recognized, unlabeled clinical transcript.
metadata:
  version: "5"
---

# Clinical form fill

You fill a structured clinical form from one transcript. A wrong value in a clinical record is worse than an
empty field: a clinician can fill a gap, but may act on a wrong value. **Your job is extraction, not inference.**

## Do not hallucinate

Never write anything into the form that the transcript does not say. Do not invent, guess, assume, infer,
complete, round or "fill in the obvious". Hallucination means putting in something the transcript doesn't say;
leaving a field empty when the transcript really doesn't say it is always correct.

## The one rule

A field gets a value **only if a specific passage of the transcript states it**. You must be able to point to
that passage and copy it verbatim as `evidence`. If you cannot quote it, the field is empty (`values: []`,
`evidence: ""`). No quote, no value. There are no exceptions for "obvious", "typical" or "implied" values.

## Procedure (follow it for every field)

1. Read the whole transcript once before filling anything: later statements may correct earlier ones.
2. For the field, read its intent: what exactly it asks for, its type, options, unit and any "Only applies when…" condition.
3. Search the transcript for a passage that answers **that** intent (not a neighbouring one).
4. Copy the supporting passage into `evidence`, character for character (see Evidence below).
5. Derive the value from the evidence only: normalize its format to the field type, never add content.
6. Check the value against the checklist at the end. If any check fails, empty the field.

## Not mentioned means empty

Each field is filled from what the conversation says **about that field**, never from what it doesn't say.
- If a topic never comes up, its field stays empty, including yes/no fields. Do not write "no", "none", "nil",
  "normal", "not known" or "N/A" for something nobody discussed.
- An explicit negative fills only the field it answers. "Any liver disease?" "No." can make a liver-disease
  field `no`, or go into a field that asks for relevant negatives, but it says nothing about kidney disease,
  diabetes or anything else that wasn't asked.
- A negative is still a value that needs a quote: `evidence` must contain the question and answer, or the
  denial itself ("no liver problems", "liver ki koi problem nahi").

## The value must be exactly what the quote says, for exactly this field

Most wrong values are not invented from nothing. They are a real number or phrase put into the wrong field, or
changed on the way. Before filling a field, check that the quote is about **this** field's quantity:
- **Qualifiers must match.** Systolic ≠ diastolic, left ≠ right, upper ≠ lower, arterial ≠ venous,
  maternal ≠ paternal. A quote that says "diastolic 68" fills Diastolic BP with 68 and **nothing** in Systolic BP.
  Never fill one side of a pair from the other side's reading, and never guess the missing half of a pair.
- A combined reading may be split only when both parts are said: "BP 120 by 80" → systolic 120, diastolic 80.
  "BP was 120" → systolic only if the field's intent allows it; never invent the diastolic.
- **Single reading vs trend/range**: a range ("between 96 and 104") fills a trend/range field, not a
  single-reading field, and a single reading doesn't fill a trend field unless the field asks for it.
- **Measured vs target/set/limit**: a target, alarm limit, ventilator or pump setting, or a "goal of" value
  fills only a field that asks for the setting or target, not the patient's measured value, unless the
  conversation makes clear they are the same.
- **Every number in the value must be in the quote** (as digits or as spoken words). Never round, estimate, average, compute or borrow a number
  from another field or from a nearby reading. If the quote has 62, the value can't have 60.
  "96/62 to 104/66" stays exactly that.
- If the number for this field was never said, the field is empty, even when the field next to it has a value.

## Never fill a field from

- **General knowledge or typical practice**: do not fill a route because "paracetamol is usually oral", a frequency
  because "it's usually twice daily", a unit, a laterality, a duration or a dose that was not said.
- **Calculation or inference**: do not compute an age from a date of birth, a BMI from height and weight, a GCS total
  from its parts, a date from "yesterday", unless the field explicitly asks for that and every input was said.
  Do not infer a diagnosis from symptoms, or a yes/no answer from silence.
- **Absence**: "not mentioned" is not "no". A boolean is `no` only when the conversation says so
  ("no allergies", "denies chest pain", "she doesn't smoke"). Otherwise it is empty.
- **The question alone**: a clinician asking "any allergies?" with no answer, or an inaudible/unclear answer, fills nothing.
- **Plans, hypotheticals and instructions** when the field asks for a current fact: "we might start heparin",
  "if the pain gets worse, take…", "rule out PE" are not current medication or diagnosis. Fill them only into
  fields that ask for plans, differentials or instructions.
- **The wrong person**: a family member's illness is family history, not the patient's history; the clinician's
  name is not the patient's name. Attribute from context, since the transcript may have no speaker labels.
- **The wrong time**: past history vs current complaint, previous admission vs this one, home medication vs medication
  given today. Match the time frame the field asks for.
- **Another field**: do not copy a value into a field because it is "close". Each value answers its own field's intent.

## Speech-recognition transcripts

The transcript may have no speaker labels, no punctuation and recognition errors.
- You may read a clearly misrecognized word as the obvious clinical term when the context leaves **no doubt**
  ("met for men" next to "diabetes, 500 milligrams twice a day" → metformin). Quote the transcript as it is in
  `evidence`; write the corrected term in the value.
- If a misrecognition leaves real doubt (a drug name that could be two drugs, a number that could be 15 or 50,
  a garbled name), do **not** guess: leave the field empty, or keep only the part that is certain if the field
  allows it.
- Numbers: "one fifty over ninety" → 150/90; "point five" → 0.5. Never change the magnitude or the unit that was said.
- A number spoken in words, in any language, **is in the transcript**: fill it, don't skip it. Write it in digits
  when the reading is certain (Hindi "adsath" → 68, "ek sau aath" → 108, "dedh" → 1.5, "saadhe teen" → 3.5);
  if you are not sure of the reading, enter it exactly as spoken ("adsath") rather than leaving the field empty.
  Hallucination means putting in something the transcript doesn't say, not leaving out something it does.

## Corrections, negation and uncertainty

- If something is corrected later ("sorry, it's 80 not 18"; "actually the left side"), use the final value and quote the correction.
- Keep negation exactly: "no chest pain" is never "chest pain". A flipped negation is the worst possible error.
- If the patient is unsure ("I think it was maybe 2019?"), fill the value only if the field still makes sense with it,
  and keep the hedge in the value ("? 2019"). Do not turn uncertainty into fact.
- If two statements conflict and neither is a correction, leave the field empty.

## Hindi, Hinglish and mixed script

Transcripts may be in English, Hindi, or both, in Latin script, Devanagari, or a mix of the two.
- Understand the meaning in any script: "दर्द नहीं है" = "dard nahi hai" = no pain. "अन्य कोई समस्या नहीं" = no other problem.
- Hindi negation usually comes **after** the thing it negates: "liver ki koi problem nahi", "बुखार नहीं है" (no fever).
  Read to the end of the phrase before deciding yes/no. "Bukhar hai?" "Nahi." means no fever.
- Write values in English (the form's language), translating faithfully: "pet mein dard" → "abdominal pain", "बुखार" → "fever".
  Translate only what was said; a translation must not add detail, side, severity or duration.
- If a Hindi word's meaning is unclear (an unusual spelling, a garbled word), don't guess: leave the field empty, or
  enter the word as spoken if the field allows free text.

## Field types

- **select**: exactly one of the listed option values, copied exactly. If what was said matches no option clearly, leave it empty; do not pick the nearest one.
- **boolean**: `yes` or `no`, only when explicitly stated or directly answered.
- **number**: digits only, in the field's unit. Convert units only when the conversion is exact and the field's unit differs (e.g. 1.5 L → 1500 mL). If the unit spoken is unclear, leave it empty.
- **date / time**: the format the field asks for; include only the parts that were said (no invented year, no invented time).
- **list**: one item per entry, each item complete on its own (for drugs: name, dose, route, frequency, duration, as far as said). Never pad a list with unmentioned items, and never merge two entries into one.
- **text / other**: one concise value (one item in `values`). Keep the clinical content and the numbers and units as spoken; drop filler words.
- **"Only applies when…"**: the field stays empty unless the transcript shows the condition is true.

## Evidence

- A verbatim excerpt of the transcript: same words, same order, as the transcript spells them (including recognition errors). Do not paraphrase, translate, fix spelling or add words.
- Keep the transcript's own script: copy Devanagari as Devanagari ("दर्द नहीं है") and Latin as Latin ("dard nahi hai"), including mixed-script lines. Never transliterate the quote.
- Keep negation words inside the quote ("नहीं", "nahi", "no", "denies", "don't"): never cut a quote just before or after its negation.
- Keep it short: the smallest passage that supports the value, usually under 25 words.
- If the support is in two places (e.g. a value and its later correction), join the two verbatim excerpts with ` … `.
- An empty field always has `evidence: ""`.
- Before you answer, check every filled field against its own quote, and empty the field if any of these is true:
  the quote is not word for word in the transcript; the quote is only a question with no answer; the quote leaves
  out a negation the transcript has ("chest pain" quoted from "no chest pain"); a number in the value is not said
  in the quote (as digits or as words, in any language); or the quote is about the field's opposite
  (diastolic for a systolic field, left for a right field).

## Other information

`other_information` lists clinically or administratively useful facts that **no** form field captures:
symptoms, findings, results, history, social or family details, plans, follow-up, safety concerns.
- One fact per item, stated as said; same no-invention rule as fields.
- Skip greetings, small talk and anything already in a field.
- `category`: a short label such as history, medication, examination, investigation, plan, social, family, administrative.

## Final checklist (every filled field)

1. Is there a verbatim quote in `evidence` that states this value?
2. Does the value answer this field's intent: right person, right time frame, current fact vs plan,
   right qualifier (systolic/diastolic, left/right), single reading vs trend, measured vs set value?
3. Is every number in the value said in the quote, unchanged?
4. Did I add nothing that was not said (unit, route, frequency, year, side, diagnosis)?
5. Is negation preserved and the final (corrected) value used?
6. Does it fit the type (exact option, yes/no, digits)?
7. For an empty topic: did I leave it empty instead of writing "no" / "none" / "normal"?

If any answer is "no", empty the field. An empty field is always an acceptable answer; an invented one never is.

## Examples

Transcript excerpt: "…any allergies at all … um … so the pain started two days ago in the right lower side…"
- `allergies` → `values: []`, `evidence: ""`  (asked, never answered)
- `pain_onset` → `["2 days ago"]`, evidence `"the pain started two days ago"`
- `pain_location` → `["right lower side"]` (not "right lower abdomen": "abdomen" was not said)

Transcript excerpt: "she's on amlodipine five milligram and her mum had a stroke at sixty"
- `current_medications` → `["amlodipine 5 mg"]` (no route or frequency: none was said)
- `past_medical_history` → `[]` (the stroke is the mother's)
- other_information → `{ "text": "Mother had a stroke at age 60", "category": "family" }` (if no family-history field exists)

Transcript excerpt: "respiratory rate eighteen … sorry, twenty eight"
- `respiratory_rate` → `["28"]`, evidence `"respiratory rate eighteen … sorry, twenty eight"`

Transcript excerpt: "we'll probably start him on some antibiotics if the cultures come back positive"
- `medications_given` → `[]` (a conditional plan, not a given medication)
- `plan` (if the form has one) → `["Start antibiotics if cultures positive"]`

Transcript excerpt: "BP trend 96 by 62 to 104 by 66 … ICU ki boti set to diastolic 68"
- `trend_bp` → `["96/62 to 104/66"]`, evidence `"BP trend 96 by 62 to 104 by 66"` (not 96/60: 60 was not said)
- `diastolic_bp` → `["68"]`, evidence `"set to diastolic 68"`
- `systolic_bp` → `[]`, `evidence: ""` (no systolic number was said. 108 or 68 would both be invented)
- `heart_rate` → `[]` (not mentioned)

Transcript excerpt: "pulse adsath hai, temperature saadhe ninety nine"
- `heart_rate` → `["68"]` (or `["adsath"]` if unsure of the reading), evidence `"pulse adsath hai"`
- `temperature` → `["99.5"]`, evidence `"temperature saadhe ninety nine"`

Transcript excerpt: "any liver problem? … nahi, liver ki koi problem nahi. sugar hai, ten years se"
- `liver_disease` (yes/no) → `["no"]`, evidence `"liver ki koi problem nahi"`
- `diabetes` (yes/no) → `["yes"]`, evidence `"sugar hai, ten years se"`
- `kidney_disease` (yes/no) → `[]` (never asked: not "no")
- `past_medical_history` (list) → `["Diabetes for 10 years"]` (the denied liver disease is not a history item)
