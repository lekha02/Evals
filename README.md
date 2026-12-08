# ASR Evals

A Next.js + MongoDB app for evaluating speech-to-text models on your own audio.
Scoring follows the Open ASR Leaderboard: WER/CER after text normalization, plus RTFx.

1. **Models**: register any number of ASR models (OpenAI, Azure OpenAI, Groq, Deepgram, AssemblyAI,
   ElevenLabs, Gemini, Hugging Face, local HF models, or any custom HTTP endpoint).
2. **Datasets**: upload audio (mp3/wav/m4a/flac/…) with reference transcripts from JSON / JSONL / TXT
   files, pasted text, or a single-sample form.
3. **Runs**: every selected model transcribes every sample. Results are stored in MongoDB.
4. **Compare**: leaderboard (corpus WER, CER, RTFx, latency), per-sample word diffs, and CSV/JSONL export.

## Setup

```bash
npm install
cp .env.example .env         # then fill in MongoDB, blob storage and API keys
npm run dev                   # http://localhost:3000
```

### Environment (`.env`)

| Variable | Purpose |
|---|---|
| `MONGODB_URI`, `MONGODB_DB` | MongoDB connection |
| `AZURE_STORAGE_CONNECTION_STRING` + `AZURE_STORAGE_CONTAINER` **or** `AZURE_BLOB_CONTAINER_SAS_URL` | Where audio is stored. If neither is set, audio goes to `./uploads` |
| `PYTHON_BIN` | Optional. Python used for scoring; defaults to `./.venv/bin/python`, else `python3` |
| `ELEVENLABS_API_KEY`, `OPENAI_API_KEY`, … | Model API keys. Each model in the UI stores only the **name** of its env var |

Restart `npm run dev` after editing `.env`.

MongoDB collections (in the `MONGODB_DB` database): `asrmodels`, `datasets`, `samples`, `runs`, `results`, `formtemplates`, `scenarios`.

## Reference transcript formats

Audio is matched to references by file name (extension and case ignored).

```jsonc
// JSON array
[{ "audio": "clip_001.mp3", "text": "hello world" }]
// JSON object
{ "clip_001.mp3": "hello world" }
// JSONL / NeMo manifest
{"audio_filepath": "clips/clip_001.mp3", "text": "hello world", "duration": 2.1}
```

```text
# TXT list (tab, | or first space as separator)
clip_001.mp3	hello world
clip_002|second clip
```

Or upload one `clip_001.txt` per `clip_001.mp3`. Recognized key fields: `audio, audio_filepath, file, filename, path, id, key, name`. Recognized text fields: `text, transcript, transcription, reference, sentence, normalized_text, label`.

## Scoring

`scripts/score.py` scores every run once all transcriptions finish. It uses Whisper's `EnglishTextNormalizer` (numbers, spellings, contractions) and `jiwer`, the same setup as the Open ASR Leaderboard; text in non-Latin scripts (e.g. Hindi) uses a script-safe normalizer instead. Set it up once:

```bash
python3 -m venv .venv && .venv/bin/pip install -r scripts/requirements.txt
```

If scoring fails, the transcripts are kept and the run shows the error; fix the setup and rescore with `POST /api/runs/<id>` `{"action":"rescore"}`.

WER and CER are corpus-level: total edits ÷ total reference words.

**CTER (clinical term error rate)**: upload clinical findings with your samples. These are entities in the reference transcript with character spans:

```json
[["allergy", "clinical_findings", [[15, 22]]], ["Dolo 650", "drugs", [[58, 66]]], ["Sleep for at least 6 to 8 hours", "advices", [[225, 256]]]]
```

Upload them under **3. Clinical findings** in bulk upload, or with **Upload clinical findings** on a dataset's page. Use one `clip_001.json` / `clip_001.findings.json` per audio file, or one file shaped like `{"clip_001.mp3": [...]}`. They can also go in a `findings` / `entities` field of your reference JSON entries. Each finding counts as an error unless all of its words match exactly with nothing inserted inside it. CTER = missed findings ÷ all findings across the run. If a span's offsets don't match after normalization, scoring uses the nearest occurrence of the finding's text instead. CTER is also reported per label (clinical findings, drugs, advices, …). The **Clinical Terms** tab lists every wrong clinical term per model, with what the model wrote instead, and can export it as CSV. Click **Rescore** on older runs to fill in what each model wrote. RTFx is total audio seconds ÷ total request seconds. For API models RTFx includes network and queueing time, so compare it only between models of the same kind.

## LLM judge (error detection)

WER counts every word difference the same, so "10" vs "ten" costs as much as "no fever" vs "fever". The LLM judge (`src/lib/judge.ts`) runs on top of the jiwer scores. It groups the word alignment into error spans and sends them, with the raw reference and transcript, to an OpenAI model. The model returns, as structured JSON:

- a **severity** for every span: `not_an_error` (equivalent form, filler, formatting, split word), `minor`, `major` (meaning changed or lost), or `critical` (wrong drug, dose, number, negation, laterality, diagnosis…)
- a **category** (drug_or_dosage, negation_or_polarity, omission, insertion_or_hallucination, number_or_unit, …) and a short explanation
- meaning-changing problems that WER didn't count (`missed_by_wer`)
- a 0–100 **meaning-fidelity score**, plus whether the meaning was preserved

The leaderboard adds **Judge** (mean score), **jWER** (WER counting only the differences the judge calls real errors), **Meaning** (% of transcripts with meaning preserved) and **Crit / Maj / Min** span counts. Each sample shows the judged errors, colored by severity. CSV/JSONL exports include all of these.

Turn it on with **LLM judge** when you create a run, or click **LLM judge** on an existing run. It only judges transcripts that don't have a judgement yet, and **Re-judge** redoes them all. Transcripts that match the reference after normalization get 100 without an API call. Configure it with `OPENAI_API_KEY` (or `JUDGE_API_KEY`), `JUDGE_MODEL` (default `gpt-4.1-mini`), `JUDGE_BASE_URL` and `JUDGE_CONCURRENCY`.

## Scenarios and form fill (end-to-end)

Use this to test long conversations (5–10 min) and the whole chain from speech to filled form when you have no recorded audio:

```
form template ──► LLM writes conversation + ground truth ──► ElevenLabs TTS ──► dataset sample
                                                                                     │
             form-fill score ◄── LLM fills form ◄── STT transcript ◄── run (WER · CER · CTER · judge)
```

1. **Forms**: **Import form JSON** takes your form definitions as they are (e.g. `nurse_admission_assessment_v1.json`, several files at once), or create a form by hand, or click **Add example form**. How a platform definition is read:

   | Platform | Used as |
   |---|---|
   | `fieldId`, `label`, `groupLabel` | field key, label, section |
   | `text`, `textarea`, `rich_text` / `number`, `integer_stepper`, `score_slider` / `date`, `time`, `datetime` / `toggle` / `radio`, `dropdown` | text / number / date-time / yes-no / one of the option **values** (labels like "4 — Spontaneous" are shown to the LLM too) |
   | `multi_select` with `optionsSource` (allergen_master, snomed_diagnosis) | a list of free-text items; the options become a per-item qualifier, e.g. "Penicillin (Severe)" |
   | `unit`, `validationRule` min/max/decimals, `sliderMin/Max` | told to the LLM; out-of-range ground truth is flagged |
   | `helpText`, `placeholder` | what to look for (there is no separate intent; an `intent` key is used if present) |
   | `conditionalVisibility` | the field is only filled when its condition holds; scenarios that fill it also fill the field it depends on |
   | `mandatory` | always filled in generated scenarios |
   | `scribeEligible` | choose per batch: test all fillable fields or only scribe-eligible ones |
   | `read_only_derived`, `signature` | skipped (computed or signed, never dictated) |
2. **Scenarios**: pick a form, the fields to test (all fillable, or scribe-eligible only), how many conversations, their length, the **field coverage** (share of fields the conversation fills; required fields are always filled) and how many **extra facts** outside the form to include. Optional difficulty settings add self-corrections, negations, numbers, sound-alike drug names, small talk and an attendant. For each scenario:
   - `SCENARIO_MODEL` writes the conversation and its ground truth: the expected value of every filled field with verbatim evidence, the fields that must stay empty, the facts outside the form, and the clinical terms.
   - The app checks that every evidence quote and clinical term appears in the transcript, and shows a warning on the scenario when one doesn't.
   - The setting and speakers are inferred from the form unless you give one (a nurse admission assessment becomes a nurse-led admission with handover; ICU forms get acute inpatient cases).
   - ElevenLabs reads each turn with its speaker's voice. Voices are numbered: Speaker 1 is whoever talks first, Speaker 2 the next new person, and so on, so two doctors get two different voices. The turns are joined into one 16 kHz mono WAV (about 19 MB for 10 minutes).
   - The WAV becomes a sample in the dataset. Its spoken text, without speaker labels, is the reference transcript, and its clinical terms become CTER findings.
   **Use my transcripts** (tab on the same card) skips generation: paste a transcript or add `.txt` / `.json` files, one scenario each. Speakers are read from line labels (`Doctor:`, `Dr Mehta:`, `Nurse Priya:`, `Wife:`, `Speaker 1:`…). Each distinct label is one person, numbered Speaker 1, 2… by first appearance, and that number picks the voice. Labels aren't spoken, so they're not part of the reference. By default this only makes the audio; no form filling happens during scenario creation.
   - **Ground truth is optional.** Without it, a run's form fill uses the reference transcript's own fill as the baseline and scores each STT transcript against it. There's no CTER, because no clinical terms are marked.
   - To score extraction accuracy and CTER, add ground truth in one of three ways: tick **Annotate ground truth with the LLM**; give `{ "fieldId": value }` values (pasted, or `values` in the JSON file), where fields you leave out are expected empty and `null` = must stay empty; or later on the scenario page with **Annotate ground truth** / **Edit ground truth**. After changing ground truth, click **Redo form fill** on runs that used the scenario.
3. **Runs**: run your STT models on that dataset with **Form fill** (and optionally **LLM judge**) checked. Form fill can also be started later from the run page. After WER/CER/CTER scoring, `FORMFILL_MODEL` fills the form from every transcript and grades each field against the scenario's expected values:

| Status | Meaning |
|---|---|
| correct / partial / incorrect | both expected and filled; exact match after normalization, otherwise the LLM grader decides |
| missed | the conversation has the value, the fill left it empty |
| hallucinated | the conversation never mentions it, the fill has a value |
| correct_empty | correctly left empty |

The run page shows a **Form fill** table per STT model with accuracy (mean field score; partial = 0.5), precision, recall and F1 over filled fields, missed and hallucinated counts and **extras captured** (facts outside the form that the fill reported). For each scenario you get the field-by-field grid, the lists of filled fields, unfilled fields and other information found, and a CSV export.

Each scenario can be downloaded as a portable JSON **fixture** (form, turns, reference, ground truth, clinical terms), and **Export fixtures** on the Scenarios page gives all completed ones as JSONL. See [docs/e2e-form-fill-test-spec.md](docs/e2e-form-fill-test-spec.md) for the full test specification, which you can implement in any stack.

Notes: **Re-voice** keeps the conversation and makes new audio (e.g. after changing voices). **Regenerate** writes a new conversation. Both replace the dataset sample, so results of older runs on the old sample no longer show its audio. Editing a form doesn't change existing scenarios, because each one keeps a copy of the fields it was generated with.

## Running Hugging Face models locally

`scripts/local_asr/server.py` serves any HF ASR model (Whisper, etc.) through an OpenAI-compatible endpoint:

```bash
pip install -r scripts/local_asr/requirements.txt   # needs ffmpeg on PATH for mp3
python scripts/local_asr/server.py --port 8001 --preload openai/whisper-large-v3-turbo
```

To use it, add a model in the UI with provider **OpenAI-compatible**, base URL `http://localhost:8001/v1`, model ID `openai/whisper-large-v3-turbo`, and no API key.
For hosted HF models, use the **Hugging Face Inference** provider with `HF_TOKEN`, or put a dedicated Inference Endpoint URL in Base URL.

## Notes

- Runs execute in the background inside the Next.js server process (`npm run dev` / `npm start`). If the server restarts mid-run, open the run and click **Resume**: finished samples are skipped and failed ones are retried.
- Serverless hosts like Vercel kill long background work. Deploy as a long-running Node server (VM, container, Azure App Service).

## Project layout

```
src/lib/        db, schemas, storage (Azure Blob/local), providers, wer, runner, references parser,
                judge, forms, scenarios (generation), tts (ElevenLabs), formfill, llm
src/app/api/    REST routes: models, datasets, samples, runs, export, stats
src/app/        UI pages: dashboard, models, datasets, runs, forms, scenarios
docs/           e2e-form-fill-test-spec.md (portable end-to-end test specification)
scripts/        score.py (leaderboard scorer), local_asr/ (local HF model server)
```
