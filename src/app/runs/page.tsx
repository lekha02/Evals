"use client";

import Link from "next/link";
import { Badge, Button, Card, ErrorNote, PageHeader, fmt, tdCls, thCls, useApi } from "@/components/ui";

type Run = {
  _id: string;
  name: string;
  status: string;
  done: number;
  total: number;
  failed: number;
  modelIds: string[];
  scorer: string;
  createdAt: string;
  datasetId?: { _id: string; name: string };
  summary: { modelName: string; wer: number | null }[];
};

export default function RunsPage() {
  const { data, error } = useApi<Run[]>("/api/runs", 5000);
  return (
    <>
      <PageHeader
        title="Evaluation runs"
        actions={<Link href="/runs/new"><Button>New run</Button></Link>}
      />
      <ErrorNote error={error} />
      <Card>
        {!data?.length ? (
          <p className="text-sm text-zinc-500">No runs yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={thCls}>Run</th>
                <th className={thCls}>Dataset</th>
                <th className={thCls}>Models</th>
                <th className={thCls}>Best WER</th>
                <th className={thCls}>Status</th>
                <th className={thCls}>Progress</th>
                <th className={thCls}>Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {data.map((r) => {
                const best = [...(r.summary ?? [])].filter((s) => s.wer != null).sort((a, b) => a.wer! - b.wer!)[0];
                return (
                  <tr key={r._id}>
                    <td className={tdCls}>
                      <Link href={`/runs/${r._id}`} className="font-medium text-indigo-600 hover:underline dark:text-indigo-400">{r.name}</Link>
                    </td>
                    <td className={tdCls}>{r.datasetId?.name ?? "—"}</td>
                    <td className={`${tdCls} tabular-nums`}>{r.modelIds.length}</td>
                    <td className={tdCls}>{best ? <>{fmt.pct(best.wer)} <span className="text-xs text-zinc-500">{best.modelName}</span></> : "—"}</td>
                    <td className={tdCls}><Badge>{r.status}</Badge></td>
                    <td className={`${tdCls} tabular-nums`}>
                      {r.done}/{r.total}
                      {r.failed > 0 && <span className="text-red-600"> ({r.failed} err)</span>}
                    </td>
                    <td className={tdCls}>{fmt.date(r.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
