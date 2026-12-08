"use client";

import { useMemo, useState } from "react";
import { Button, Card, ErrorNote, Field, Input, PageHeader, Textarea, api, cx, fmt, jsonInit, tdCls, thCls, useApi } from "@/components/ui";
import { importForm, type FormField } from "@/lib/forms";

type Form = { _id: string; name: string; description: string; fields: FormField[]; updatedAt: string };

const PLACEHOLDER = `[
  { "key": "chief_complaint", "label": "Chief complaint", "type": "text", "intent": "Main reason for the visit", "required": true },
  { "key": "known_allergies", "label": "Known allergies", "type": "list", "intent": "Drug or food allergies" },
  { "key": "smoking_status", "label": "Smoking status", "type": "select", "options": ["never", "former", "current"] }
]`;

export default function FormsPage() {
  const { data, error, reload } = useApi<Form[]>("/api/forms");
  const [editing, setEditing] = useState<Form | "new" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** Import one or more form definition JSON files (platform format or simple format). */
  async function importFiles(files: FileList | null) {
    if (!files?.length) return;
    setActionError(null);
    setNotice(null);
    const done: string[] = [];
    const errors: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const definition = JSON.parse(await file.text());
        const name = Array.isArray(definition) ? file.name.replace(/\.json$/i, "").replace(/[_-]+/g, " ") : undefined;
        const f = await api<{ name: string; fields: unknown[]; skipped: string[] }>("/api/forms", jsonInit("POST", { definition, name }));
        done.push(`${f.name}: ${f.fields.length} fields${f.skipped.length ? ` (skipped ${f.skipped.length} derived/signature: ${f.skipped.join(", ")})` : ""}`);
      } catch (e) {
        errors.push(`${file.name}: ${(e as Error).message}`);
      }
    }
    if (done.length) setNotice(`Imported ${done.join(" · ")}`);
    if (errors.length) setActionError(errors.join("\n"));
    reload();
  }

  async function addExample() {
    setActionError(null);
    try {
      await api("/api/forms", jsonInit("POST", { example: true }));
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    }
  }
  async function remove(f: Form) {
    if (!confirm(`Delete form "${f.name}"? Scenarios already generated from it keep their own copy of the fields.`)) return;
    try {
      await api(`/api/forms/${f._id}`, { method: "DELETE" });
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    }
  }

  return (
    <>
      <PageHeader
        title="Forms"
        sub="Forms whose fields get autofilled from a conversation. Each field's intent tells the LLM what to extract; fields without an intent use their label."
        actions={
          <>
            <label className="inline-flex cursor-pointer items-center justify-center rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800">
              Import form JSON
              <input type="file" accept=".json,application/json" multiple className="hidden" onChange={(e) => { importFiles(e.target.files); e.target.value = ""; }} />
            </label>
            <Button variant="secondary" onClick={addExample}>Add example form</Button>
            <Button onClick={() => setEditing("new")}>New form</Button>
          </>
        }
      />
      <ErrorNote error={error || actionError} />
      {notice && <p className="mb-4 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">{notice}</p>}
      {editing && <Editor form={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
      <Card>
        {!data?.length ? (
          <p className="text-sm text-zinc-500">No forms yet. Add the example form to get started.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={thCls}>Form</th>
                <th className={thCls}>Fields</th>
                <th className={thCls}>Required</th>
                <th className={thCls}>Updated</th>
                <th className={thCls}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {data.map((f) => (
                <tr key={f._id}>
                  <td className={tdCls}>
                    <div className="font-medium">{f.name}</div>
                    {f.description && <div className="text-xs text-zinc-500">{f.description}</div>}
                  </td>
                  <td className={`${tdCls} tabular-nums`}>{f.fields.length}</td>
                  <td className={`${tdCls} tabular-nums`}>{f.fields.filter((x) => x.required).length}</td>
                  <td className={tdCls}>{fmt.date(f.updatedAt)}</td>
                  <td className={`${tdCls} whitespace-nowrap text-right`}>
                    <Button variant="ghost" onClick={() => setEditing(f)}>Edit</Button>
                    <Button variant="danger" onClick={() => remove(f)}>Delete</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

function Editor({ form, onClose, onSaved }: { form: Form | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(form?.name ?? "");
  const [description, setDescription] = useState(form?.description ?? "");
  const [json, setJson] = useState(form ? JSON.stringify(form.fields, null, 2) : PLACEHOLDER);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const parsed = useMemo(() => {
    try {
      const r = importForm(json);
      return { fields: r.fields, name: r.name, description: r.description, skipped: r.skipped, error: null };
    } catch (e) {
      return { fields: null, name: undefined, description: undefined, skipped: [] as string[], error: (e as Error).message };
    }
  }, [json]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = { name: name.trim() || parsed.name, description: description || parsed.description || "", fields: parsed.fields };
      if (form) await api(`/api/forms/${form._id}`, jsonInit("PUT", body));
      else await api("/api/forms", jsonInit("POST", body));
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Card title={form ? `Edit ${form.name}` : "New form"} className="mb-6" actions={<Button variant="ghost" onClick={onClose}>Close</Button>}>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-3">
          <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder={parsed.name ?? ""} /></Field>
          <Field label="Description"><Input value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
          <Field
            label="Fields (JSON)"
            hint={<>Paste a whole form definition (fieldId / fieldType / options / unit / validationRule / conditionalVisibility / scribeEligible…) or a simple list: <code>key</code>, <code>label</code>, <code>type</code> (text, number, date, time, datetime, boolean, select, multiselect, list), optional <code>intent</code>, <code>options</code>, <code>required</code>. Required/mandatory fields are always filled in generated scenarios. Derived and signature fields are skipped.</>}
          >
            <Textarea rows={22} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
          </Field>
          <ErrorNote error={error || (json.trim() ? parsed.error : null)} />
          {parsed.skipped.length > 0 && <p className="text-xs text-zinc-500">Skipped (not dictated): {parsed.skipped.join(", ")}</p>}
          <Button onClick={save} disabled={busy || !(name.trim() || parsed.name) || !parsed.fields}>{busy ? "Saving…" : "Save form"}</Button>
        </div>
        <div>
          <p className="mb-2 text-xs font-medium text-zinc-600 dark:text-zinc-400">Preview ({parsed.fields?.length ?? 0} fields)</p>
          <div className="max-h-[38rem] overflow-auto rounded-md border border-zinc-200 dark:border-zinc-800">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-zinc-50 dark:bg-zinc-950">
                <tr><th className={thCls}>Key</th><th className={thCls}>Type</th><th className={thCls}>What the LLM looks for</th></tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {(parsed.fields ?? []).map((f) => (
                  <tr key={f.key}>
                    <td className={cx(tdCls, "font-mono")}>
                      {f.key}{f.required && <span className="text-red-600"> *</span>}
                      {f.section && <div className="font-sans text-zinc-400">{f.section}</div>}
                    </td>
                    <td className={tdCls}>
                      {f.type}{f.sourceType && f.sourceType !== f.type && <span className="text-zinc-400"> ({f.sourceType})</span>}
                      {f.unit && <div className="text-zinc-500">{f.unit}{f.min != null || f.max != null ? ` · ${f.min ?? "…"}–${f.max ?? "…"}` : ""}</div>}
                      {f.options?.length ? <div className="text-zinc-500">{f.options.join(" | ")}</div> : null}
                    </td>
                    <td className={tdCls}>
                      <div className="font-medium">{f.label}</div>
                      {f.intent || f.hint || <span className="text-zinc-500">(no intent; uses the label)</span>}
                      {f.dependsOn && <div className="text-amber-600">only when {f.dependsOn.key} {f.dependsOn.operator === "equals" ? "=" : "≠"} {String(f.dependsOn.value)}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </Card>
  );
}
