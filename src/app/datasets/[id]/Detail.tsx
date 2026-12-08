"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { BulkUploader } from "@/components/BulkUploader";
import { FindingChips } from "@/components/Findings";
import { buildFindingsMap, type Finding } from "@/lib/findings";
import { baseKey } from "@/lib/references";
import {
  Button,
  Card,
  ErrorNote,
  Field,
  PageHeader,
  Pager,
  Textarea,
  api,
  fmt,
  jsonInit,
  tdCls,
  thCls,
  useApi,
} from "@/components/ui";

type Sample = { _id: string; name: string; reference: string; durationSec: number; sizeBytes: number; source: string; findings?: Finding[] };
type Data = {
  dataset: { _id: string; name: string; description: string; language: string; sampleCount: number; totalDurationSec: number };
  samples: Sample[];
  total: number;
  missing: number;
  withFindings: number;
};
const LIMIT = 10;

export default function DatasetDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [page, setPage] = useState(0);
  const { data, error, reload } = useApi<Data>(`/api/datasets/${id}?page=${page}&limit=${LIMIT}`);
  const [showBulk, setShowBulk] = useState(false);
  const [single, setSingle] = useState<{ file: File | null; reference: string }>({ file: null, reference: "" });
  const [singleErr, setSingleErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [findingsMsg, setFindingsMsg] = useState<{ ok: boolean; text: string } | null>(null);

  /** Attach clinical findings files to existing samples, matched by file name. */
  async function uploadFindings(input: HTMLInputElement) {
    const list = input.files;
    if (!list?.length || !data) return;
    setFindingsMsg(null);
    try {
      const files = await Promise.all([...list].map(async (f) => ({ name: f.name, text: await f.text() })));
      const map = buildFindingsMap(files);
      // Match against every sample, not just the page on screen.
      const all = await api<{ samples: Pick<Sample, "_id" | "name">[] }>(`/api/datasets/${id}?names=1`);
      const targets = all.samples.filter((s) => map.has(baseKey(s.name)));
      const failures: string[] = [];
      for (const s of targets) {
        await api(`/api/samples/${s._id}`, jsonInit("PATCH", { findings: map.get(baseKey(s.name)) })).catch((e: Error) =>
          failures.push(`${s.name}: ${e.message}`)
        );
      }
      const unmatched = map.size - targets.length;
      setFindingsMsg({
        ok: !failures.length && targets.length > 0,
        text: !map.size
          ? "No clinical findings found in those files."
          : `Attached findings to ${targets.length - failures.length} sample(s)` +
            (unmatched > 0 ? `; ${unmatched} entr${unmatched === 1 ? "y" : "ies"} matched no sample name` : "") +
            (failures.length ? `; failed: ${failures.join("; ")}` : "") +
            ". Rescore existing runs to update their CTER.",
      });
      reload();
    } catch (e) {
      setFindingsMsg({ ok: false, text: (e as Error).message });
    } finally {
      input.value = "";
    }
  }
  async function clearFindings(s: Sample) {
    if (!confirm(`Remove the clinical findings from ${s.name}?`)) return;
    await api(`/api/samples/${s._id}`, jsonInit("PATCH", { findings: null }));
    reload();
  }

  async function saveRef(s: Sample, reference: string) {
    if (reference === s.reference) return;
    await api(`/api/samples/${s._id}`, jsonInit("PATCH", { reference }));
    reload();
  }
  async function removeSample(s: Sample) {
    if (!confirm(`Delete ${s.name}?`)) return;
    await api(`/api/samples/${s._id}`, { method: "DELETE" });
    reload();
  }
  async function removeDataset() {
    if (!confirm("Delete this dataset, its audio, and all runs on it?")) return;
    await api(`/api/datasets/${id}`, { method: "DELETE" });
    router.push("/datasets");
  }
  async function addSingle(e: React.FormEvent) {
    e.preventDefault();
    if (!single.file) return;
    setBusy(true);
    setSingleErr(null);
    const fd = new FormData();
    fd.append("audio", single.file);
    fd.append("reference", single.reference);
    fd.append("source", "form");
    try {
      await api(`/api/datasets/${id}/samples`, { method: "POST", body: fd });
      setSingle({ file: null, reference: "" });
      (e.target as HTMLFormElement).reset();
      reload();
    } catch (err) {
      setSingleErr((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const d = data?.dataset;
  // Deleting the last sample of the last page: step back a page.
  if (data && !data.samples.length && page > 0) setPage(Math.max(0, Math.ceil(data.total / LIMIT) - 1));
  const missing = data?.missing ?? 0;
  const withFindings = data?.withFindings ?? 0;

  return (
    <>
      <PageHeader
        title={d?.name ?? "Dataset"}
        sub={d && <>{d.sampleCount} samples · {fmt.dur(d.totalDurationSec)} of audio · language {d.language}{missing > 0 && <span className="text-amber-600"> · {missing} without reference</span>} · {withFindings} with clinical findings</>}
        actions={
          <>
            <Link href={`/runs/new?dataset=${id}`}><Button>Evaluate</Button></Link>
            <Button variant="secondary" onClick={() => setShowBulk((v) => !v)}>{showBulk ? "Hide bulk upload" : "Bulk add"}</Button>
            <Button variant="danger" onClick={removeDataset}>Delete</Button>
          </>
        }
      />
      <ErrorNote error={error} />
      <div className="space-y-6">
        {showBulk && (
          <Card title="Bulk add samples">
            <BulkUploader ensureDataset={async () => id} onDone={() => { setShowBulk(false); reload(); }} />
          </Card>
        )}

        <Card title="Add a single sample">
          <form onSubmit={addSingle} className="grid items-end gap-3 md:grid-cols-[260px_1fr_auto]">
            <Field label="Audio">
              <input type="file" accept="audio/*" required onChange={(e) => setSingle({ ...single, file: e.target.files?.[0] ?? null })} className="block w-full text-sm" />
            </Field>
            <Field label="Reference transcript">
              <Textarea rows={2} value={single.reference} onChange={(e) => setSingle({ ...single, reference: e.target.value })} />
            </Field>
            <Button type="submit" disabled={busy || !single.file}>Add</Button>
          </form>
          <div className="mt-2"><ErrorNote error={singleErr} /></div>
        </Card>

        <Card title="Clinical findings">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <label className="cursor-pointer">
              <span className="inline-block rounded-md bg-indigo-600 px-3 py-1.5 text-white hover:bg-indigo-500">Upload clinical findings</span>
              <input type="file" multiple accept=".json,.jsonl,application/json" className="hidden" onChange={(e) => uploadFindings(e.target)} />
            </label>
            <span className="text-xs text-zinc-500">
              Matched to samples by file name: one <code>clip_001.json</code> (or <code>clip_001.findings.json</code>) per clip containing{" "}
              <code>{`[["fever", "clinical_findings", [[36, 41]]], …]`}</code>, or one file <code>{`{"clip_001.mp3": [...], …}`}</code>. Replaces a sample&apos;s existing findings.
            </span>
          </div>
          {findingsMsg && <p className={`mt-2 text-sm ${findingsMsg.ok ? "text-emerald-600" : "text-amber-600"}`}>{findingsMsg.text}</p>}
        </Card>

        <Card title={`Samples${data ? ` (${data.total})` : ""}`}>
          {!data?.samples.length ? (
            <p className="text-sm text-zinc-500">No samples yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className={thCls}>File</th>
                  <th className={thCls}>Audio</th>
                  <th className={thCls}>Reference (click to edit)</th>
                  <th className={thCls}>Length</th>
                  <th className={thCls}></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {data.samples.map((s) => (
                  <tr key={s._id}>
                    <td className={`${tdCls} font-mono text-xs`}>
                      {s.name}
                      <div className="text-zinc-400">{s.source}</div>
                    </td>
                    <td className={tdCls}>
                      <audio controls preload="none" src={`/api/samples/${s._id}/audio`} className="h-8 w-56" />
                    </td>
                    <td className={`${tdCls} w-full`}>
                      <textarea
                        defaultValue={s.reference}
                        rows={2}
                        onBlur={(e) => saveRef(s, e.target.value)}
                        placeholder="(missing — type the reference transcript)"
                        className="w-full resize-y rounded border border-transparent bg-transparent px-1 hover:border-zinc-300 focus:border-indigo-500 focus:outline-none dark:hover:border-zinc-700"
                      />
                      {!!s.findings?.length && (
                        <div className="flex items-start gap-2">
                          <FindingChips findings={s.findings} reference={s.reference} />
                          <button type="button" onClick={() => clearFindings(s)} className="mt-1 shrink-0 text-xs text-zinc-400 hover:text-red-600" title="Remove clinical findings">
                            ✕
                          </button>
                        </div>
                      )}
                    </td>
                    <td className={`${tdCls} tabular-nums`}>{fmt.dur(s.durationSec)}</td>
                    <td className={tdCls}>
                      <Button variant="danger" onClick={() => removeSample(s)}>Delete</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data && <Pager page={page} total={data.total} limit={LIMIT} onPage={setPage} />}
        </Card>
      </div>
    </>
  );
}
