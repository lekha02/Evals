"use client";

import { useMemo, useState } from "react";
import { buildFindingsMap } from "@/lib/findings";
import { baseKey, buildReferenceMap, type RefFile } from "@/lib/references";
import { FindingChips } from "./Findings";
import { Button, ErrorNote, Field, Textarea, api, cx, tdCls, thCls } from "./ui";

const AUDIO_ACCEPT = ".mp3,.wav,.m4a,.flac,.ogg,.webm,.mp4,.aac,.opus,audio/*";
const PARALLEL_UPLOADS = 3;

type Origin = "file" | "json" | "text";

/**
 * Pick audio files + reference transcripts (JSON / JSONL / TXT files or pasted text)
 * + optional clinical findings, preview the matching, then upload each clip.
 */
export function BulkUploader({
  ensureDataset,
  onDone,
}: {
  /** Returns the dataset id to upload into (may create the dataset). */
  ensureDataset: () => Promise<string>;
  onDone: (datasetId: string) => void;
}) {
  const [audio, setAudio] = useState<File[]>([]);
  const [refFiles, setRefFiles] = useState<(RefFile & { kind: Origin })[]>([]);
  const [findingsFiles, setFindingsFiles] = useState<RefFile[]>([]);
  const [pasted, setPasted] = useState("");
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Findings can come from dedicated files or be embedded in reference JSON entries; dedicated files win.
  const findingsMap = useMemo(
    () => buildFindingsMap([...refFiles.filter((f) => f.kind === "json"), ...findingsFiles]),
    [refFiles, findingsFiles]
  );

  const matched = useMemo(() => {
    const names = audio.map((f) => f.name);
    // Build per-origin maps so each sample records where its reference came from.
    const layers: [Origin, Map<string, string>][] = [
      ["json", buildReferenceMap(refFiles.filter((f) => f.kind === "json"), names)],
      ["file", buildReferenceMap(refFiles.filter((f) => f.kind === "file"), names)],
      ["text", buildReferenceMap([], names, pasted)],
    ];
    return audio.map((f) => {
      const k = baseKey(f.name);
      const findings = findingsMap.get(k);
      if (overrides[f.name] !== undefined) return { file: f, ref: overrides[f.name], origin: "text" as Origin, findings };
      for (const [origin, map] of layers) if (map.has(k)) return { file: f, ref: map.get(k)!, origin, findings };
      return { file: f, ref: "", origin: "file" as Origin, findings };
    });
  }, [audio, refFiles, pasted, overrides, findingsMap]);

  const missing = matched.filter((m) => !m.ref.trim()).length;
  const withFindings = matched.filter((m) => m.findings?.length).length;

  async function addFindingsFiles(list: FileList | null) {
    if (!list) return;
    const read = await Promise.all([...list].map(async (f) => ({ name: f.name, text: await f.text() })));
    setFindingsFiles((prev) => [...prev.filter((p) => !read.some((r) => r.name === p.name)), ...read]);
  }

  async function addRefFiles(list: FileList | null) {
    if (!list) return;
    const read = await Promise.all(
      [...list].map(async (f) => ({
        name: f.name,
        text: await f.text(),
        kind: (/\.jsonl?$/i.test(f.name) ? "json" : "file") as Origin,
      }))
    );
    setRefFiles((prev) => [...prev.filter((p) => !read.some((r) => r.name === p.name)), ...read]);
  }

  async function upload() {
    setError(null);
    try {
      const id = await ensureDataset();
      let done = 0;
      setProgress({ done, total: matched.length });
      const queue = [...matched];
      const failures: string[] = [];
      await Promise.all(
        Array.from({ length: PARALLEL_UPLOADS }, async () => {
          for (let item = queue.shift(); item; item = queue.shift()) {
            const fd = new FormData();
            fd.append("audio", item.file);
            fd.append("reference", item.ref);
            fd.append("source", item.origin);
            fd.append("findings", JSON.stringify(item.findings ?? []));
            try {
              await api(`/api/datasets/${id}/samples`, { method: "POST", body: fd });
            } catch (e) {
              failures.push(`${item.file.name}: ${(e as Error).message}`);
            }
            setProgress({ done: ++done, total: matched.length });
          }
        })
      );
      if (failures.length) setError(`${failures.length} upload(s) failed:\n${failures.join("\n")}`);
      else onDone(id);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="space-y-5">
      <div className="grid gap-4 md:grid-cols-3">
        <Field label="1. Audio files" hint="mp3, wav, m4a, flac, ogg… Select many at once.">
          <input
            type="file"
            multiple
            accept={AUDIO_ACCEPT}
            onChange={(e) => setAudio((prev) => [...prev, ...[...(e.target.files ?? [])].filter((f) => !prev.some((p) => p.name === f.name))])}
            className="block w-full text-sm file:mr-3 file:rounded-md file:border-0 file:bg-indigo-50 file:px-3 file:py-1.5 file:text-indigo-700 dark:file:bg-indigo-950 dark:file:text-indigo-300"
          />
        </Field>
        <Field
          label="2. Reference transcripts (files)"
          hint={<>JSON / JSONL (<code>{`{"audio": "a.mp3", "text": "..."}`}</code>), a TXT list (<code>a.mp3⇥text</code>), or one <code>a.txt</code> per <code>a.mp3</code>.</>}
        >
          <input
            type="file"
            multiple
            accept=".json,.jsonl,.txt,application/json,text/plain"
            onChange={(e) => addRefFiles(e.target.files)}
            className="block w-full text-sm file:mr-3 file:rounded-md file:border-0 file:bg-indigo-50 file:px-3 file:py-1.5 file:text-indigo-700 dark:file:bg-indigo-950 dark:file:text-indigo-300"
          />
          {refFiles.length > 0 && <span className="text-xs text-zinc-500">{refFiles.map((f) => f.name).join(", ")}</span>}
        </Field>
        <Field
          label="3. Clinical findings (optional)"
          hint={<>Used for CTER. One <code>a.json</code> / <code>a.findings.json</code> per <code>a.mp3</code> with <code>{`[["fever", "clinical_findings", [[36, 41]]], …]`}</code>, or one file mapping <code>{`{"a.mp3": [...]}`}</code>.</>}
        >
          <input
            type="file"
            multiple
            accept=".json,.jsonl,application/json"
            onChange={(e) => addFindingsFiles(e.target.files)}
            className="block w-full text-sm file:mr-3 file:rounded-md file:border-0 file:bg-indigo-50 file:px-3 file:py-1.5 file:text-indigo-700 dark:file:bg-indigo-950 dark:file:text-indigo-300"
          />
          {findingsFiles.length > 0 && (
            <span className="text-xs text-zinc-500">
              {findingsFiles.length} file(s) · <button type="button" className="underline" onClick={() => setFindingsFiles([])}>clear</button>
            </span>
          )}
        </Field>
      </div>
      <Field label="…or paste references as text (JSON, JSONL, or one “filename<TAB or |>transcript” per line)">
        <Textarea rows={4} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={"clip_001.mp3\tHello and welcome to the show.\nclip_002|Today we're talking about speech recognition."} />
      </Field>

      {audio.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-sm">
            <span>
              <b>{audio.length}</b> audio files · <b>{audio.length - missing}</b> with references
              {missing > 0 && <span className="text-amber-600"> · {missing} missing (they can be filled in below or later)</span>}
              {(withFindings > 0 || findingsFiles.length > 0) && <> · <b>{withFindings}</b> with clinical findings</>}
              {findingsMap.size > withFindings && audio.length > 0 && (
                <span className="text-amber-600"> · {findingsMap.size - withFindings} findings entr{findingsMap.size - withFindings === 1 ? "y" : "ies"} matched no audio file</span>
              )}
            </span>
            <Button variant="ghost" onClick={() => { setAudio([]); setOverrides({}); }}>Clear</Button>
          </div>
          <div className="max-h-96 overflow-auto rounded-md border border-zinc-200 dark:border-zinc-800">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-zinc-50 dark:bg-zinc-900">
                <tr>
                  <th className={thCls}>Audio</th>
                  <th className={thCls}>Reference</th>
                  <th className={thCls}>Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {matched.map((m) => (
                  <tr key={m.file.name} className={cx(!m.ref.trim() && "bg-amber-50 dark:bg-amber-950/30")}>
                    <td className={`${tdCls} whitespace-nowrap font-mono text-xs`}>{m.file.name}</td>
                    <td className={tdCls}>
                      <textarea
                        rows={1}
                        value={m.ref}
                        onChange={(e) => setOverrides({ ...overrides, [m.file.name]: e.target.value })}
                        className="w-full resize-y rounded border border-transparent bg-transparent px-1 text-sm hover:border-zinc-300 focus:border-indigo-500 focus:outline-none dark:hover:border-zinc-700"
                        placeholder="(no reference — type one)"
                      />
                      <FindingChips findings={m.findings} reference={m.ref} />
                    </td>
                    <td className={`${tdCls} text-xs text-zinc-500`}>{m.ref.trim() ? m.origin : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ErrorNote error={error} />
      <div className="flex items-center gap-3">
        <Button onClick={upload} disabled={!audio.length || (progress != null && progress.done < progress.total)}>
          Upload {audio.length || ""} sample{audio.length === 1 ? "" : "s"}
        </Button>
        {progress && (
          <div className="flex flex-1 items-center gap-2 text-sm text-zinc-500">
            <div className="h-2 flex-1 overflow-hidden rounded bg-zinc-200 dark:bg-zinc-800">
              <div className="h-full bg-indigo-600 transition-all" style={{ width: `${(progress.done / progress.total) * 100}%` }} />
            </div>
            {progress.done}/{progress.total}
          </div>
        )}
      </div>
    </div>
  );
}
