"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Badge, Button, Card, ErrorNote, Field, Input, PageHeader, Pager, Select, Textarea, api, cx, fmt, jsonInit, tdCls, thCls, useApi } from "@/components/ui";
import { buildFindingsMap, parseFindings, type Finding } from "@/lib/findings";
import { baseKey } from "@/lib/references";
import { parseTranscript, valuesFromJson, type Turn } from "@/lib/transcript";

type Form = { _id: string; name: string; fields: { key: string; scribeEligible?: boolean; required?: boolean; dependsOn?: { key: string } }[] };
type Dataset = { _id: string; name: string; sampleCount: number };
type Config = {
  generationModel: string;
  formFillModel: string;
  ttsModel: string;
  voices: string[];
  ttsProvider: TtsProviderId;
  ttsProviders: { id: TtsProviderId; label: string; model: string; voices: string[]; error: string | null }[];
  challenges: { key: string; description: string }[];
  errors: string[];
};
type TtsProviderId = "elevenlabs" | "fish-openrouter" | "azure";

/** Per-provider help for the model and voice fields. */
const TTS_HELP: Record<TtsProviderId, { model?: string; voice: string; voiceLabel: string }> = {
  elevenlabs: {
    model: "ElevenLabs model: multilingual_v2 = best quality; turbo/flash = faster and cheaper.",
    voiceLabel: "voice ID",
    voice: "ElevenLabs voice IDs (from your voice library).",
  },
  "fish-openrouter": {
    model: "OpenRouter model ID (fish-audio/drama-3).",
    voiceLabel: "Fish voice ID",
    voice: "Fish Audio voice model IDs (reference_id, from fish.audio). The defaults are public Drama 3 voices (Adrian, Delia, Sheila).",
  },
  azure: {
    voiceLabel: "Azure voice",
    voice: "Azure voice names, e.g. en-US-Ava:DragonHDLatestNeural, en-IN-NeerjaNeural, hi-IN-SwaraNeural. The locale prefix sets the SSML language.",
  },
};

type ScenarioRow = {
  _id: string;
  name: string;
  status: string;
  error: string;
  warnings: string[];
  active: boolean;
  datasetId?: { _id: string; name: string };
  durationSec: number;
  createdAt: string;
  form?: { name: string };
  params?: { targetMinutes?: number; seed?: string; source?: string; linked?: boolean };
  filledFields: number;
  totalFields: number;
  extrasCount: number;
  termCount: number;
};

const STEP_LABEL: Record<string, string> = { queued: "queued", generating: "writing conversation", annotating: "annotating transcript", tts: "text-to-speech", saving: "saving audio", completed: "completed", failed: "failed" };

const LIMIT = 10;

export default function ScenariosPage() {
  const [poll, setPoll] = useState(true);
  const [page, setPage] = useState(0);
  const res = useApi<{ items: ScenarioRow[]; total: number; busy: boolean }>(`/api/scenarios?page=${page}&limit=${LIMIT}`, poll ? 3000 : undefined);
  const list = { ...res, data: res.data?.items };
  const busy = !!res.data?.busy;
  if (res.data && poll !== busy) setPoll(busy);

  return (
    <>
      <PageHeader
        title="Scenarios"
        sub={<>End-to-end test data: an LLM writes a clinical conversation from a form (consultation, ICU admission, nursing assessment, handover…) (ground truth: filled fields, unfilled fields, extra info, clinical terms), a TTS provider (ElevenLabs, Fish Audio Drama 3 or Azure AI Speech) voices it, and it lands in a dataset. Run any STT models on that dataset with <b>Form fill</b> on to score ASR → CTER → form filling.</>}
      />
      <Generator onCreated={() => { setPoll(true); setPage(0); list.reload(); }} />
      <ErrorNote error={list.error} />
      <Card
        title={`Generated scenarios (${res.data?.total ?? 0})`}
        actions={res.data?.total ? <a href={"/api/scenarios?format=fixtures"} download><Button variant="secondary" title="All completed scenarios as JSONL test fixtures">Export fixtures</Button></a> : null}
      >
        {!list.data?.length ? (
          <p className="text-sm text-zinc-500">None yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={thCls}>Scenario</th>
                <th className={thCls}>Dataset</th>
                <th className={thCls}>Status</th>
                <th className={`${thCls} text-right`}>Audio</th>
                <th className={`${thCls} text-right`} title="Fields the conversation fills / all form fields">Filled</th>
                <th className={`${thCls} text-right`} title="Facts outside the form">Extras</th>
                <th className={`${thCls} text-right`} title="Clinical terms (CTER findings)">Terms</th>
                <th className={thCls}>Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {list.data.map((s) => (
                <tr key={s._id}>
                  <td className={tdCls}>
                    <Link href={`/scenarios/${s._id}`} className="font-medium text-indigo-600 hover:underline dark:text-indigo-400">{s.name}</Link>
                    <div className="text-xs text-zinc-500">{s.form?.name}{s.params?.linked ? " · uploaded recording" : s.params?.source === "provided" ? " · your transcript" : s.params?.seed ? ` · ${s.params.seed}` : ""}</div>
                  </td>
                  <td className={tdCls}>{s.datasetId ? <Link className="hover:underline" href={`/datasets/${s.datasetId._id}`}>{s.datasetId.name}</Link> : "—"}</td>
                  <td className={tdCls}>
                    <Badge tone={s.status === "completed" ? "completed" : s.status === "failed" ? "failed" : "running"}>{STEP_LABEL[s.status] ?? s.status}</Badge>
                    {!s.active && !["completed", "failed", "queued"].includes(s.status) && <div className="text-xs text-amber-600">interrupted: open it and click Resume</div>}
                    {s.error && <div className="max-w-xs truncate text-xs text-red-600" title={s.error}>{s.error}</div>}
                    {s.warnings?.length > 0 && <div className="text-xs text-amber-600" title={s.warnings.join("\n")}>{s.warnings.length} warning(s)</div>}
                  </td>
                  <td className={`${tdCls} text-right tabular-nums`}>{fmt.dur(s.durationSec)}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{s.totalFields ? `${s.filledFields}/${s.totalFields}` : "—"}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{s.extrasCount || "—"}</td>
                  <td className={`${tdCls} text-right tabular-nums`}>{s.termCount || "—"}</td>
                  <td className={tdCls}>{fmt.date(s.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {res.data && <Pager page={page} total={res.data.total} limit={LIMIT} onPage={setPage} />}
      </Card>
    </>
  );
}

type Entry = { name: string; turns: Turn[]; values?: Record<string, unknown>; findings?: Finding[]; speakers: Record<string, string>; labelled: boolean };

/** Clinical findings inside a JSON transcript file: { findings } or an exported fixture's ground_truth.clinical_terms. */
function findingsInJson(v: unknown): Finding[] | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const gt = o.ground_truth as Record<string, unknown> | undefined;
  for (const x of [o.findings, o.clinical_findings, o.clinical_terms, gt?.clinical_terms]) {
    const f = parseFindings(x);
    if (f?.length) return f;
  }
  return undefined;
}

const words = (turns: Turn[]) => turns.reduce((n, t) => n + t.text.split(/\s+/).length, 0);

function Generator({ onCreated }: { onCreated: () => void }) {
  const forms = useApi<Form[]>("/api/forms");
  const datasets = useApi<Dataset[]>("/api/datasets");
  const config = useApi<Config>("/api/scenarios/config");
  const [mode, setMode] = useState<"generate" | "provided">("generate");
  const [formId, setFormTemplateId] = useState("");
  const [datasetId, setDatasetId] = useState("");
  const [datasetName, setDatasetName] = useState("");
  const [count, setCount] = useState(3);
  const [targetMinutes, setTargetMinutes] = useState(7);
  const [coverage, setCoverage] = useState(70);
  const [extrasCount, setExtrasCount] = useState(4);
  const [setting, setSetting] = useState("");
  const [scope, setScope] = useState<"all" | "scribe">("all");
  const [language, setLanguage] = useState("en");
  const [notes, setNotes] = useState("");
  const [challenges, setChallenges] = useState<string[]>(["corrections", "negations", "numbers", "drug_names"]);
  const [voiceEdits, setVoices] = useState<Config["voices"] | null>(null);
  const [ttsEdit, setTtsModel] = useState<string | null>(null);
  const [providerEdit, setProvider] = useState<TtsProviderId | null>(null);
  // Provided mode
  const [entries, setEntries] = useState<Entry[]>([]);
  const [paste, setPaste] = useState("");
  const [pasteName, setPasteName] = useState("");
  const [pasteValues, setPasteValues] = useState("");
  const [pasteFindings, setPasteFindings] = useState("");
  const [annotate, setAnnotate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Defaults come from the server until the user edits them.
  const formTemplateId = formId || forms.data?.[0]?._id || "";
  const ttsProvider: TtsProviderId = providerEdit ?? config.data?.ttsProvider ?? "elevenlabs";
  const providerCfg = config.data?.ttsProviders?.find((p) => p.id === ttsProvider);
  const ttsName = providerCfg?.label ?? "ElevenLabs";
  const help = TTS_HELP[ttsProvider];
  const voices = voiceEdits ?? providerCfg?.voices ?? config.data?.voices ?? null;
  const ttsModel = ttsEdit ?? providerCfg?.model ?? config.data?.ttsModel ?? "";
  const pickProvider = (p: TtsProviderId) => {
    // Voice IDs and models don't carry over between providers: start from the new provider's defaults.
    setProvider(p);
    setVoices(null);
    setTtsModel(null);
  };

  const form = forms.data?.find((f) => f._id === formTemplateId);
  const scribeCount = form?.fields.filter((f) => f.scribeEligible).length ?? 0;
  // Same rule as the server: scribe-eligible fields plus the fields their conditions depend on.
  const inScope = !form ? 0 : scope === "all" ? form.fields.length : new Set(form.fields.filter((f) => f.scribeEligible).flatMap((f) => [f.key, ...(f.dependsOn ? [f.dependsOn.key] : [])])).size;
  const toggle = (k: string) => setChallenges((c) => (c.includes(k) ? c.filter((x) => x !== k) : [...c, k]));

  // The pasted transcript, parsed live for the preview.
  const pasted = useMemo(() => {
    if (!paste.trim()) return null;
    try {
      const p = parseTranscript(paste);
      let values: Record<string, unknown> | undefined;
      if (pasteValues.trim()) {
        const v = JSON.parse(pasteValues);
        values = valuesFromJson(v) ?? (v && typeof v === "object" && !Array.isArray(v) ? v : undefined);
        if (!values) throw new Error("Ground-truth values must be a JSON object: { \"fieldId\": value }");
      }
      let findings: Finding[] | undefined;
      if (pasteFindings.trim()) {
        // A list for this transcript, or a { "<name>": [...] } file: take its (only) list.
        const map = buildFindingsMap([{ name: "pasted.json", text: pasteFindings }]);
        findings = map.size ? [...map.values()][0] : undefined;
        if (!findings) throw new Error('Clinical findings must be a list like [["fever", "clinical_findings", [[36, 41]]], …] or { "<name>": [...] }');
      }
      return { entry: { name: pasteName, turns: p.turns, values, findings, speakers: p.speakers, labelled: p.labelled } as Entry, error: null };
    } catch (e) {
      return { entry: null, error: (e as Error).message };
    }
  }, [paste, pasteName, pasteValues, pasteFindings]);
  const all = [...entries, ...(pasted?.entry ? [pasted.entry] : [])];

  async function addFiles(files: FileList | null) {
    if (!files?.length) return;
    setError(null);
    const add: Entry[] = [];
    const errs: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const text = await file.text();
        let src: unknown = text;
        let values: Record<string, unknown> | undefined;
        let findings: Finding[] | undefined;
        if (/\.json$/i.test(file.name)) {
          src = JSON.parse(text);
          values = valuesFromJson(src);
          findings = findingsInJson(src);
          // A fixture exported from this app: { conversation: { turns } , ground_truth: { values } }
          const conv = (src as { conversation?: { turns?: unknown } })?.conversation;
          if (conv?.turns) src = { turns: conv.turns };
        }
        const p = parseTranscript(src);
        if (!p.turns.length) throw new Error("no text found");
        add.push({ name: file.name.replace(/\.(txt|json|md)$/i, ""), turns: p.turns, values, findings, speakers: p.speakers, labelled: p.labelled });
      } catch (e) {
        errs.push(`${file.name}: ${(e as Error).message}`);
      }
    }
    setEntries((x) => [...x, ...add]);
    if (errs.length) setError(errs.join("\n"));
  }

  /** Clinical findings files for the added transcript files, matched by name (same formats as on a dataset page). */
  async function addFindingsFiles(files: FileList | null) {
    if (!files?.length) return;
    setError(null);
    const map = buildFindingsMap(await Promise.all(Array.from(files).map(async (f) => ({ name: f.name, text: await f.text() }))));
    if (!map.size) return setError("No clinical findings found in those files.");
    let matched = 0;
    const next = entries.map((e) => {
      const f = map.get(baseKey(e.name)) ?? map.get(baseKey(e.name.replace(/[._-](findings|clinical_findings)$/i, "")));
      if (f) matched++;
      return f ? { ...e, findings: f } : e;
    });
    // One transcript and one list: pair them whatever the names.
    if (!matched && entries.length === 1 && map.size === 1) {
      next[0] = { ...entries[0], findings: [...map.values()][0] };
      matched = 1;
    }
    setEntries(next);
    if (matched < map.size) setError(`Clinical findings: ${matched} of ${map.size} matched a transcript file by name (${[...map.keys()].filter((k) => !entries.some((e) => baseKey(e.name) === k)).slice(0, 5).join(", ")} didn't).`);
  }

  async function generate() {
    setBusy(true);
    setError(null);
    try {
      const common = { formTemplateId, datasetId: datasetId || undefined, datasetName, scope, language, ttsProvider, voices: voices?.filter(Boolean), ttsModel };
      const body =
        mode === "generate"
          ? { ...common, count, targetMinutes, coverage: coverage / 100, extrasCount, setting, notes, challenges }
          : { ...common, mode: "provided", annotate, transcripts: all.map((e) => ({ name: e.name, turns: e.turns, values: e.values, findings: e.findings })) };
      await api("/api/scenarios", jsonInit("POST", body));
      if (mode === "provided") {
        setEntries([]);
        setPaste("");
        setPasteName("");
        setPasteValues("");
        setPasteFindings("");
      }
      onCreated();
      datasets.reload();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }

  const tab = (m: typeof mode, label: string) => (
    <button
      onClick={() => setMode(m)}
      className={cx("rounded-md px-3 py-1.5 text-sm font-medium", mode === m ? "bg-indigo-600 text-white" : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800")}
    >
      {label}
    </button>
  );

  return (
    <Card title="Create scenarios" className="mb-6" actions={<div className="flex gap-1">{tab("generate", "Generate with LLM")}{tab("provided", "Use my transcripts")}</div>}>
      {[...(config.data?.errors ?? []), ...(providerCfg?.error ? [providerCfg.error] : [])].map((e) => <div key={e} className="mb-3"><ErrorNote error={e} /></div>)}
      {forms.data && !forms.data.length ? (
        <p className="text-sm text-zinc-500">No forms yet. <Link className="text-indigo-600 underline" href="/forms">Import or create one (or add the example form)</Link> first.</p>
      ) : (
        <div className="space-y-4">
          <p className="text-xs text-zinc-500">
            {mode === "generate"
              ? `The LLM invents each conversation and its ground truth from the form, then ${ttsName} voices it.`
              : `Your transcripts are used as they are: ${ttsName} voices each one and it becomes a dataset sample (reference = your transcript). No form filling happens here; that's done in runs.`}
          </p>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Form" hint="The form to autofill. Import yours on the Forms page.">
              <Select value={formTemplateId} onChange={(e) => setFormTemplateId(e.target.value)}>
                {forms.data?.map((f) => <option key={f._id} value={f._id}>{f.name} ({f.fields.length} fields)</option>)}
              </Select>
            </Field>
            <Field label="Dataset" hint="Each scenario becomes one audio sample (with its reference transcript) in this dataset.">
              <Select value={datasetId} onChange={(e) => setDatasetId(e.target.value)}>
                <option value="">New dataset…</option>
                {datasets.data?.map((d) => <option key={d._id} value={d._id}>{d.name} ({d.sampleCount})</option>)}
              </Select>
            </Field>
            {!datasetId && (
              <Field label="New dataset name">
                <Input value={datasetName} onChange={(e) => setDatasetName(e.target.value)} placeholder={form ? `${form.name} scenarios — <date>` : ""} />
              </Field>
            )}
          </div>

          {mode === "generate" ? (
            <div className="grid gap-3 md:grid-cols-4">
              <Field label="Number of scenarios" hint="Conversations to create; each gets a different case."><Input type="number" min={1} max={50} value={count} onChange={(e) => setCount(Number(e.target.value))} /></Field>
              <Field label="Target length (minutes)" hint="~140 spoken words per minute"><Input type="number" min={1} max={15} value={targetMinutes} onChange={(e) => setTargetMinutes(Number(e.target.value))} /></Field>
              <Field label="Field coverage (%)" hint={form ? `≈ ${Math.round((inScope * coverage) / 100)} of ${inScope} fields filled (required ones always); the rest never mentioned` : undefined}>
                <Input type="number" min={0} max={100} value={coverage} onChange={(e) => setCoverage(Number(e.target.value))} />
              </Field>
              <Field label="Extra facts outside the form" hint="Useful facts no field captures; tests whether they're reported as other information."><Input type="number" min={0} max={20} value={extrasCount} onChange={(e) => setExtrasCount(Number(e.target.value))} /></Field>
            </div>
          ) : (
            <div className="space-y-3 rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex cursor-pointer items-center justify-center rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800">
                  Add transcript files
                  <input type="file" accept=".txt,.md,.json,text/plain,application/json" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
                </label>
                {entries.length > 0 && (
                  <label className="inline-flex cursor-pointer items-center justify-center rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800" title="Matched to the transcript files by name: call.txt ↔ call.json / call.findings.json, or one file { &quot;call&quot;: [...] }">
                    Add clinical findings files
                    <input type="file" accept=".json,application/json" multiple className="hidden" onChange={(e) => { addFindingsFiles(e.target.files); e.target.value = ""; }} />
                  </label>
                )}
                <span className="text-xs text-zinc-500">
                  .txt with a speaker label per line (<code>Doctor: …</code>, <code>Nurse Priya: …</code>, <code>Speaker 2: …</code>), or .json (<code>{"[{ speaker, text }]"}</code>, <code>{"{ turns, values }"}</code>, or a fixture exported from here). One file = one scenario.
                </span>
              </div>
              <div className="grid gap-3 lg:grid-cols-3">
                <div className="space-y-2 lg:col-span-2">
                  <Field label="…or paste a transcript" hint="One turn per line, prefixed with the speaker's label. Each distinct label is one person (Speaker 1, 2… by first appearance). Labels aren't spoken, so they're left out of the reference transcript.">
                    <Textarea rows={8} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"Nurse: Good morning, I'm Priya, I'll be admitting you today.\nPatient: Morning. I've had fever for three days…\nDr Mehta: Her heart rate is 112, BP 90 by 60."} className="font-sans text-sm" />
                  </Field>
                  <Field label="Name (optional)"><Input value={pasteName} onChange={(e) => setPasteName(e.target.value)} placeholder="Defaults to a title the LLM writes" /></Field>
                </div>
                <div className="space-y-3">
                <Field
                  label="Your ground-truth values (optional JSON)"
                  hint={<>Field ID → expected value, e.g. <code>{'{"na_hr": 112, "na_airway_type": "Natural Airway"}'}</code>. <code>null</code> = must stay empty. {annotate ? "Overrides the LLM annotation for the fields you give." : "Fields you leave out are expected to stay empty."} Leave empty for audio only.</>}
                >
                  <Textarea rows={6} value={pasteValues} onChange={(e) => setPasteValues(e.target.value)} placeholder={'{\n  "na_hr": 112,\n  "na_referral": null\n}'} />
                </Field>
                <Field
                  label="Clinical findings (optional JSON, for CTER)"
                  hint={
                    <>
                      Same format as on a dataset page: <code>{'[["noradrenaline", "drugs", [[40, 53]]], …]'}</code> or <code>{'{ "<name>": [...] }'}</code>. Positions are checked against the transcript; terms that don&apos;t line up are found by their text.{" "}
                      <label className="cursor-pointer text-indigo-600 underline">
                        Load from file
                        <input type="file" accept=".json,application/json" className="hidden" onChange={async (e) => { const f = e.target.files?.[0]; if (f) setPasteFindings(await f.text()); e.target.value = ""; }} />
                      </label>
                    </>
                  }
                >
                  <Textarea rows={4} value={pasteFindings} onChange={(e) => setPasteFindings(e.target.value)} placeholder={'[["noradrenaline", "drugs", [[40, 53]]]]'} />
                </Field>
                </div>
              </div>
              <label className="flex cursor-pointer items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={annotate} onChange={(e) => setAnnotate(e.target.checked)} />
                <span>
                  <span className="font-medium">Annotate ground truth with the LLM</span>
                  <span className="block text-xs text-zinc-500">
                    Off (default): audio only. Runs then score each STT transcript&apos;s form fill against the form fill of your reference transcript, which shows what transcription errors broke, and CTER only works if you add clinical findings above.
                    On: the LLM also writes the expected field values, information outside the form and (unless you give your own) the clinical terms for CTER, so runs can score extraction accuracy too. You can add or edit ground truth later on the scenario page.
                  </span>
                </span>
              </label>
              {pasted?.error && <ErrorNote error={pasted.error} />}
              {all.length > 0 && (
                <table className="w-full text-xs">
                  <thead><tr><th className={thCls}>Transcript</th><th className={`${thCls} text-right`}>Turns</th><th className={`${thCls} text-right`}>Words</th><th className={`${thCls} text-right`}>≈ Audio</th><th className={thCls}>Speakers</th><th className={thCls}>Your values</th><th className={`${thCls} text-right`} title="Clinical findings for CTER">Clinical terms</th><th className={thCls}></th></tr></thead>
                  <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                    {all.map((e, i) => {
                      const w = words(e.turns);
                      const isPaste = i >= entries.length;
                      return (
                        <tr key={i}>
                          <td className={tdCls}>{e.name || <i className="text-zinc-400">pasted transcript</i>}</td>
                          <td className={`${tdCls} text-right tabular-nums`}>{e.turns.length}</td>
                          <td className={`${tdCls} text-right tabular-nums`}>{w}</td>
                          <td className={`${tdCls} text-right tabular-nums`}>{fmt.dur((w / 140) * 60)}</td>
                          <td className={tdCls}>
                            {!e.labelled ? (
                              <span className="text-amber-600">no speaker labels: all read by Speaker 1</span>
                            ) : (
                              Object.entries(e.speakers).map(([k, v]) => {
                                const label = e.turns.find((t) => t.speaker.toLowerCase() === k)?.speaker ?? k;
                                return <span key={k} className="mr-2">{label} → <b>{v}</b></span>;
                              })
                            )}
                          </td>
                          <td className={tdCls}>{e.values ? `${Object.keys(e.values).length} field(s)` : annotate ? "LLM annotates all" : <span className="text-zinc-400">none (audio only)</span>}</td>
                          <td className={`${tdCls} text-right tabular-nums`}>{e.findings?.length ? e.findings.length : annotate ? <span className="text-zinc-400">LLM</span> : <span className="text-zinc-400">—</span>}</td>
                          <td className={`${tdCls} text-right`}>
                            {!isPaste && <Button variant="ghost" onClick={() => setEntries((x) => x.filter((_, j) => j !== i))}>Remove</Button>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Fields to test" hint={scope === "scribe" ? "Other fields may still come up in the conversation; they're scored as information outside the form." : "Every fillable field (derived and signature fields are never included)."}>
              <Select value={scope} onChange={(e) => setScope(e.target.value as "all" | "scribe")}>
                <option value="all">All fillable fields{form ? ` (${form.fields.length})` : ""}</option>
                <option value="scribe" disabled={!scribeCount}>Scribe-eligible only{form ? ` (${scribeCount})` : ""}</option>
              </Select>
            </Field>
            {mode === "generate" && (
              <Field label="Setting" hint="Where the conversation happens. Leave empty to infer it (and who speaks) from the form."><Input value={setting} onChange={(e) => setSetting(e.target.value)} placeholder="e.g. Medical ICU at a tertiary hospital in India" /></Field>
            )}
            <Field label="Language code" hint="Language of the conversation and the voices (en, hi…)."><Input value={language} onChange={(e) => setLanguage(e.target.value)} /></Field>
            <Field label="Text-to-speech" hint="Who voices the conversation. Keys go in .env.">
              <Select value={ttsProvider} onChange={(e) => pickProvider(e.target.value as TtsProviderId)}>
                {(config.data?.ttsProviders ?? []).map((p) => <option key={p.id} value={p.id}>{p.label}{p.error ? " (no key)" : ""}</option>)}
              </Select>
            </Field>
            {help.model && <Field label="TTS model" hint={help.model}><Input value={ttsModel} onChange={(e) => setTtsModel(e.target.value)} /></Field>}
          </div>

          {mode === "generate" && (
            <>
              <div>
                <p className="mb-1 text-xs font-medium text-zinc-600 dark:text-zinc-400">Make it challenging <span className="font-normal text-zinc-500">— situations that commonly break STT or form filling</span></p>
                <div className="grid gap-1 md:grid-cols-2">
                  {config.data?.challenges.map((c) => (
                    <label key={c.key} className="flex cursor-pointer items-start gap-2 text-sm">
                      <input type="checkbox" className="mt-1" checked={challenges.includes(c.key)} onChange={() => toggle(c.key)} />
                      <span><span className="font-medium">{c.key.replace(/_/g, " ")}</span> <span className="text-xs text-zinc-500">{c.description}</span></span>
                    </label>
                  ))}
                </div>
              </div>
              <Field label="Extra instructions for the conversation writer (optional)" hint="E.g. specialty, accents, Indian names, code-mixed phrases, a specific case to cover.">
                <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} className="font-sans text-sm" />
              </Field>
            </>
          )}
          {voices && (
            <div>
              <div className="grid gap-3 md:grid-cols-4">
                {voices.map((v, i) => (
                  <Field key={i} label={`Speaker ${i + 1} ${help.voiceLabel}`}>
                    <div className="flex gap-1">
                      <Input value={v} onChange={(e) => setVoices(voices.map((x, j) => (j === i ? e.target.value.trim() : x)))} className="font-mono text-xs" />
                      {voices.length > 1 && (
                        <Button variant="ghost" title="Remove this speaker's voice" onClick={() => setVoices(voices.filter((_, j) => j !== i))}>✕</Button>
                      )}
                    </div>
                  </Field>
                ))}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-zinc-500">
                <span>
                  {help.voice} Speaker 1 is whoever talks first in the conversation, Speaker 2 the next new person, and so on.
                  {mode === "generate" ? " Generated conversations have at most this many people." : " With more people than voices, voices are reused in turn."}
                </span>
                {voices.length < 8 && <Button variant="ghost" onClick={() => setVoices([...voices, ""])}>+ Add speaker</Button>}
              </div>
            </div>
          )}
          <ErrorNote error={error} />
          <div className="flex items-center gap-3">
            {mode === "generate" ? (
              <Button onClick={generate} disabled={busy || !formTemplateId || !!config.data?.errors.length || !!providerCfg?.error}>{busy ? "Starting…" : `Generate ${count} scenario${count === 1 ? "" : "s"}`}</Button>
            ) : (
              <Button onClick={generate} disabled={busy || !formTemplateId || !all.length || !!pasted?.error || !!config.data?.errors.length || !!providerCfg?.error}>
                {busy ? "Starting…" : `${annotate ? "Annotate & voice" : "Create audio for"} ${all.length || ""} transcript${all.length === 1 ? "" : "s"}`}
              </Button>
            )}
            {config.data && (
              <span className="text-xs text-zinc-500">
                {mode === "generate" ? `Conversation writer: ${config.data.generationModel} (SCENARIO_MODEL) · then ${ttsName} TTS` : annotate ? `Annotator: ${config.data.generationModel} (SCENARIO_MODEL) · then ${ttsName} TTS` : `${ttsName} TTS only`} · 2 at a time in the background
              </span>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
