"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { BulkUploader } from "@/components/BulkUploader";
import { Card, Field, Input, PageHeader, api, jsonInit } from "@/components/ui";

export default function NewDatasetPage() {
  const router = useRouter();
  const [meta, setMeta] = useState({ name: "", description: "", language: "en" });
  const created = useRef<string | null>(null);

  async function ensureDataset() {
    if (created.current) return created.current;
    if (!meta.name.trim()) throw new Error("Give the dataset a name first");
    const d = await api<{ _id: string }>("/api/datasets", jsonInit("POST", meta));
    created.current = d._id;
    return d._id;
  }

  return (
    <>
      <PageHeader title="New dataset" sub="Upload audio and its reference transcripts." />
      <div className="space-y-6">
        <Card title="Details">
          <div className="grid gap-3 md:grid-cols-[1fr_2fr_120px]">
            <Field label="Name">
              <Input value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} placeholder="e.g. Call-center clips Nov 2026" />
            </Field>
            <Field label="Description">
              <Input value={meta.description} onChange={(e) => setMeta({ ...meta, description: e.target.value })} />
            </Field>
            <Field label="Language">
              <Input value={meta.language} onChange={(e) => setMeta({ ...meta, language: e.target.value })} />
            </Field>
          </div>
        </Card>
        <Card title="Samples">
          <BulkUploader ensureDataset={ensureDataset} onDone={(id) => router.push(`/datasets/${id}`)} />
        </Card>
      </div>
    </>
  );
}
