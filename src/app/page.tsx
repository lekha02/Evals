"use client";

import Link from "next/link";
import { Badge, Button, Card, ErrorNote, PageHeader, fmt, tdCls, thCls, useApi } from "@/components/ui";

type Stats = {
  models: number;
  datasets: number;
  runs: number;
  storage: string;
  recent: { _id: string; name: string; status: string; done: number; total: number; createdAt: string; datasetId?: { name: string } }[];
};

export default function Dashboard() {
  const { data, error } = useApi<Stats>("/api/stats");
  return (
    <>
      <PageHeader
        title="Dashboard"
        sub="Upload audio and reference transcripts, run speech-to-text models, and compare WER / CER / RTFx."
        actions={
          <Link href="/runs/new">
            <Button>New evaluation run</Button>
          </Link>
        }
      />
      <ErrorNote error={error} />
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        {[
          { label: "Models", value: data?.models, href: "/models" },
          { label: "Datasets", value: data?.datasets, href: "/datasets" },
          { label: "Runs", value: data?.runs, href: "/runs" },
        ].map((s) => (
          <Link key={s.label} href={s.href} className="rounded-lg border border-zinc-200 bg-white p-4 hover:border-indigo-400 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="text-xs text-zinc-500">{s.label}</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">{s.value ?? "—"}</div>
          </Link>
        ))}
      </div>
      <Card title="Recent runs">
        {!data?.recent.length ? (
          <p className="text-sm text-zinc-500">
            No runs yet. Start by <Link className="text-indigo-600 underline" href="/models">adding models</Link> and{" "}
            <Link className="text-indigo-600 underline" href="/datasets/new">uploading a dataset</Link>.
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={thCls}>Run</th>
                <th className={thCls}>Dataset</th>
                <th className={thCls}>Status</th>
                <th className={thCls}>Progress</th>
                <th className={thCls}>Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {data.recent.map((r) => (
                <tr key={r._id}>
                  <td className={tdCls}>
                    <Link className="font-medium text-indigo-600 hover:underline dark:text-indigo-400" href={`/runs/${r._id}`}>
                      {r.name}
                    </Link>
                  </td>
                  <td className={tdCls}>{r.datasetId?.name ?? "—"}</td>
                  <td className={tdCls}><Badge>{r.status}</Badge></td>
                  <td className={`${tdCls} tabular-nums`}>{r.done}/{r.total}</td>
                  <td className={tdCls}>{fmt.date(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {data && (
        <p className="mt-4 text-xs text-zinc-500">
          Storage: <b>{data.storage === "azure" ? "Azure Blob" : "local ./uploads"}</b>
        </p>
      )}
    </>
  );
}
