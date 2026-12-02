"use client";

import Link from "next/link";
import { Button, Card, ErrorNote, PageHeader, fmt, tdCls, thCls, useApi } from "@/components/ui";

type Dataset = { _id: string; name: string; description: string; language: string; sampleCount: number; totalDurationSec: number; createdAt: string };

export default function DatasetsPage() {
  const { data, error } = useApi<Dataset[]>("/api/datasets");
  return (
    <>
      <PageHeader
        title="Datasets"
        sub="Audio clips with reference transcripts."
        actions={
          <Link href="/datasets/new">
            <Button>New dataset</Button>
          </Link>
        }
      />
      <ErrorNote error={error} />
      <Card>
        {!data?.length ? (
          <p className="text-sm text-zinc-500">No datasets yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={thCls}>Name</th>
                <th className={thCls}>Language</th>
                <th className={thCls}>Samples</th>
                <th className={thCls}>Audio</th>
                <th className={thCls}>Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {data.map((d) => (
                <tr key={d._id}>
                  <td className={tdCls}>
                    <Link href={`/datasets/${d._id}`} className="font-medium text-indigo-600 hover:underline dark:text-indigo-400">
                      {d.name}
                    </Link>
                    {d.description && <div className="text-xs text-zinc-500">{d.description}</div>}
                  </td>
                  <td className={tdCls}>{d.language}</td>
                  <td className={`${tdCls} tabular-nums`}>{d.sampleCount}</td>
                  <td className={`${tdCls} tabular-nums`}>{fmt.dur(d.totalDurationSec)}</td>
                  <td className={tdCls}>{fmt.date(d.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
