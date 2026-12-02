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

MongoDB collections (in the `MONGODB_DB` database): `asrmodels`, `datasets`, `samples`, `runs`, `results`.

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
src/lib/        db, schemas, storage (Azure Blob/local), providers, wer, runner, references parser
src/app/api/    REST routes: models, datasets, samples, runs, export, stats
src/app/        UI pages: dashboard, models, datasets, runs
scripts/        score.py (leaderboard scorer), local_asr/ (local HF model server)
```
