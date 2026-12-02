import { spawn } from "child_process";
import { existsSync } from "fs";
import path from "path";
import type { Finding } from "./findings";
import type { SampleScore } from "./wer";

/** PYTHON_BIN if set, else the project's .venv (see README), else python3 on PATH. */
function pythonBin() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const venv = path.join(/*turbopackIgnore: true*/ process.cwd(), ".venv", "bin", "python");
  return existsSync(venv) ? venv : "python3";
}

/** Batch-score with scripts/score.py (Whisper EnglishTextNormalizer + jiwer, plus clinical term errors from findings). */
export function scoreWithPython(
  pairs: { id: string; ref: string; hyp: string; findings?: Finding[] }[]
): Promise<Map<string, SampleScore>> {
  return new Promise((resolve, reject) => {
    const proc = spawn(/*turbopackIgnore: true*/ pythonBin(), [
      path.join(process.cwd(), "scripts", "score.py"),
    ]);
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error(`score.py exited ${code}: ${err.slice(-1000)}`));
      try {
        const parsed = JSON.parse(out) as { results: (SampleScore & { id: string })[] };
        resolve(new Map(parsed.results.map(({ id, ...s }) => [id, s])));
      } catch (e) {
        reject(e);
      }
    });
    proc.stdin.end(JSON.stringify({ pairs }));
  });
}

