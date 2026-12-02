#!/usr/bin/env python3
"""
Local ASR server for open-source Hugging Face models (Whisper, Parakeet via transformers, etc.).

Exposes an OpenAI-compatible endpoint so the app can evaluate it with the
"openai-compatible" provider:

    POST /v1/audio/transcriptions   (multipart: file, model, language?)
    -> {"text": "..."}

Setup:
    pip install -r scripts/local_asr/requirements.txt   # also needs ffmpeg on PATH for mp3
    python scripts/local_asr/server.py --port 8001 --preload openai/whisper-large-v3-turbo

In the app, add a model:
    provider = openai-compatible
    baseUrl  = http://localhost:8001/v1
    modelId  = openai/whisper-large-v3-turbo   (any HF ASR model id)
    apiKeyEnv = (leave empty)
"""
import argparse
import threading

import torch
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from transformers import pipeline

app = FastAPI(title="Local ASR server")
_pipes = {}
_lock = threading.Lock()

DEVICE = "cuda:0" if torch.cuda.is_available() else ("mps" if torch.backends.mps.is_available() else "cpu")
DTYPE = torch.float16 if DEVICE.startswith("cuda") else torch.float32


def get_pipe(model_id: str):
    with _lock:
        if model_id not in _pipes:
            print(f"Loading {model_id} on {DEVICE} ...", flush=True)
            _pipes[model_id] = pipeline(
                "automatic-speech-recognition",
                model=model_id,
                device=DEVICE,
                torch_dtype=DTYPE,
            )
        return _pipes[model_id]


@app.get("/health")
def health():
    return {"ok": True, "device": DEVICE, "loaded": list(_pipes)}


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    file: UploadFile = File(...),
    model: str = Form("openai/whisper-large-v3-turbo"),
    language: str | None = Form(None),
):
    data = await file.read()
    try:
        pipe = get_pipe(model)
        kwargs = {"return_timestamps": True}  # enables >30s long-form for Whisper
        if language and "whisper" in model.lower():
            kwargs["generate_kwargs"] = {"language": language, "task": "transcribe"}
        out = pipe(data, **kwargs)
    except Exception as e:  # surface the error to the app
        raise HTTPException(status_code=500, detail=str(e))
    return {"text": out["text"].strip()}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8001)
    ap.add_argument("--preload", nargs="*", default=[], help="HF model ids to load at startup")
    args = ap.parse_args()
    for m in args.preload:
        get_pipe(m)
    uvicorn.run(app, host=args.host, port=args.port)
