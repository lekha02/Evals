/**
 * Form templates for the form-fill evaluation. Pure TS: safe to import in the browser.
 *
 * Two input formats are accepted (see cleanFields / importForm):
 *
 * 1. Simple:
 *    { "key": "known_allergies", "label": "Known allergies", "type": "list",
 *      "intent": "Drug or food allergies…", "options": [], "required": false }
 *
 * 2. Platform form definitions (fieldId / fieldType / groupLabel / options [{label, value}] /
 *    unit / validationRule / conditionalVisibility / scribeEligible / helpText / placeholder …),
 *    e.g. nurse_admission_assessment, intensivist_admission_assessment. Fields that can't be
 *    dictated (read_only_derived, signature) are skipped.
 *
 * What the LLM is told to look for: `intent`; else helpText/placeholder plus the label. Units, ranges,
 * options and conditions are always added. Values are strings; list/multiselect values are string
 * arrays; missing = null.
 */

export const FIELD_TYPES = ["text", "number", "date", "time", "datetime", "boolean", "select", "multiselect", "list"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export type FormField = {
  key: string;
  label: string;
  type: FieldType;
  intent?: string;
  options?: string[]; // allowed values
  optionLabels?: string[]; // display labels, same order as options (platform forms)
  required?: boolean;
  // Platform metadata (all optional):
  section?: string;
  hint?: string; // helpText / placeholder
  unit?: string;
  min?: number;
  max?: number;
  decimals?: number;
  dependsOn?: { key: string; operator: "equals" | "not_equals"; value: string | boolean };
  scribeEligible?: boolean;
  sourceType?: string; // original fieldType, e.g. integer_stepper
  catalogue?: string; // optionsSource for catalogue-backed multi-selects (allergen_master, snomed_diagnosis)
};

export type FieldValue = string | string[] | null;

export const isListType = (t: FieldType) => t === "list" || t === "multiselect";

const condText = (f: FormField, all?: FormField[]) => {
  if (!f.dependsOn) return "";
  const parent = all?.find((x) => x.key === f.dependsOn!.key);
  const v = f.dependsOn.value === true ? "yes" : f.dependsOn.value === false ? "no" : String(f.dependsOn.value);
  return ` Only applies when "${parent?.label ?? f.dependsOn.key}" ${f.dependsOn.operator === "equals" ? "is" : "is not"} ${v}; otherwise leave empty.`;
};

/** The text the LLM sees for a field: what to extract, in which shape, with which constraints. */
export function fieldInstruction(f: FormField, all?: FormField[]) {
  const what = (f.intent?.trim() || (f.hint ? `${f.label} — ${f.hint}` : `the ${f.label || f.key}`)).replace(/[.\s]+$/, "");
  const opts = f.options?.length
    ? ` One of: ${f.options.map((o, i) => (f.optionLabels?.[i] && f.optionLabels[i] !== o ? `${o} (${f.optionLabels[i]})` : o)).join(" | ")}.`
    : "";
  const shape =
    isListType(f.type)
        ? " (list: one item per entry)"
        : f.type === "boolean"
          ? ' ("yes" or "no")'
          : f.type === "number"
            ? ` (number${f.unit ? ` in ${f.unit}` : ""}${f.min != null || f.max != null ? `, ${f.min ?? "…"}–${f.max ?? "…"}` : ""}${f.decimals ? `, ${f.decimals} decimal` : ""}; digits only, no unit)`
            : f.type === "date" || f.type === "time" || f.type === "datetime"
              ? ` (${f.type} as said)`
              : f.unit
                ? ` (in ${f.unit})`
                : "";
  const section = f.section ? `[${f.section}] ` : "";
  return `${f.key} — ${section}${f.label}${shape}: ${what}.${opts}${condText(f, all)}`;
}

const TYPE_MAP: Record<string, FieldType> = {
  text: "text", textarea: "text", rich_text: "text", string: "text",
  number: "number", integer: "number", integer_stepper: "number", score_slider: "number", decimal: "number",
  date: "date", time: "time", datetime: "datetime",
  toggle: "boolean", checkbox: "boolean", boolean: "boolean", switch: "boolean",
  radio: "select", dropdown: "select", select: "select",
  multi_select: "multiselect", multiselect: "multiselect", list: "list",
};
/** Platform field types that are computed or signed, never dictated. */
const NOT_FILLABLE = new Set(["read_only_derived", "signature", "derived", "computed", "file", "image", "attachment", "heading", "label"]);

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

function toKey(s: string) {
  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** One raw field (either format) → FormField, or null if it can't be filled from speech. */
function toField(o: Record<string, unknown>, i: number): FormField | null {
  const platform = "fieldId" in o || "fieldType" in o;
  const rawType = String(o.fieldType ?? o.type ?? "text").toLowerCase();
  if (platform && (NOT_FILLABLE.has(rawType) || o.readOnlyDerived === true)) return null;
  const label = String(o.label ?? o.displayName ?? o.name ?? o.fieldId ?? o.key ?? "").trim();
  const key = toKey(String(o.fieldId ?? o.key ?? o.name ?? label)).slice(0, 80);
  if (!key) throw new Error(`field #${i + 1} needs a key or label`);

  let type: FieldType = (FIELD_TYPES as readonly string[]).includes(rawType) ? (rawType as FieldType) : TYPE_MAP[rawType] ?? "text";
  // Options: ["a", "b"] or [{ label, value }]
  const rawOpts = Array.isArray(o.options) ? o.options : [];
  let options = rawOpts.map((x) => (x && typeof x === "object" ? String((x as Record<string, unknown>).value ?? (x as Record<string, unknown>).label ?? "") : String(x))).filter(Boolean);
  let optionLabels = rawOpts.map((x) => (x && typeof x === "object" ? String((x as Record<string, unknown>).label ?? (x as Record<string, unknown>).value ?? "") : String(x)));
  const catalogue = str(o.optionsSource);
  let hint = [str(o.helpText), str(o.placeholder) && !/^search/i.test(String(o.placeholder)) ? (/^e\.?g\b/i.test(String(o.placeholder).trim()) ? str(o.placeholder) : `e.g. ${str(o.placeholder)}`) : undefined].filter(Boolean).join(" ");
  if (catalogue && type === "multiselect") {
    // Catalogue-backed multi-select (allergen_master, snomed_diagnosis): items come from the catalogue;
    // the listed options are a per-item qualifier (severity, diagnosis type…).
    type = "list";
    if (options.length) hint = `${hint ? hint + " " : ""}Items from the ${catalogue} catalogue; add each item's qualifier if said (${optionLabels.join(" | ")}), e.g. "<item> (${optionLabels[0]})".`;
    options = [];
    optionLabels = [];
  }
  if (type === "select" && options.length === 2 && options.every((x) => /^(yes|no)$/i.test(x))) {
    options = ["Yes", "No"];
    optionLabels = [];
  }
  const vr = (o.validationRule && typeof o.validationRule === "object" ? o.validationRule : {}) as Record<string, unknown>;
  const cv = (o.conditionalVisibility && typeof o.conditionalVisibility === "object" ? o.conditionalVisibility : null) as Record<string, unknown> | null;
  const dependsOn =
    cv && str(cv.dependsOnFieldId) && (cv.action ?? "show") === "show"
      ? { key: toKey(String(cv.dependsOnFieldId)), operator: (cv.operator === "not_equals" ? "not_equals" : "equals") as "equals" | "not_equals", value: typeof cv.value === "boolean" ? cv.value : String(cv.value ?? "") }
      : undefined;
  const intent = str(o.intent)?.slice(0, 1000);
  if (!platform) {
    // Round-trip of our own format (e.g. editing a stored form): keep the metadata as is.
    if (str(o.hint)) hint = str(o.hint)!;
    if (Array.isArray(o.optionLabels) && o.optionLabels.length === options.length) optionLabels = o.optionLabels.map(String);
  }
  const ownDep = !platform && o.dependsOn && typeof o.dependsOn === "object" ? (o.dependsOn as FormField["dependsOn"]) : undefined;
  const min = num(vr.min ?? o.sliderMin ?? o.min);
  const max = num(vr.max ?? o.sliderMax ?? o.max);
  const f: FormField = {
    key,
    label: (label || key).slice(0, 200),
    type,
    ...(intent ? { intent } : {}),
    ...(options.length ? { options: options.slice(0, 100) } : {}),
    ...(options.length && optionLabels.some((l, j) => l && l !== options[j]) ? { optionLabels: optionLabels.slice(0, 100) } : {}),
    ...(o.required || o.mandatory ? { required: true } : {}),
    ...(str(o.groupLabel ?? o.section) ? { section: str(o.groupLabel ?? o.section)!.slice(0, 200) } : {}),
    ...(hint ? { hint: hint.slice(0, 1000) } : {}),
    ...(str(o.unit) ? { unit: str(o.unit) } : {}),
    ...(min != null ? { min } : {}),
    ...(max != null ? { max } : {}),
    ...(num(vr.decimalPlaces ?? o.decimals) ? { decimals: num(vr.decimalPlaces ?? o.decimals) } : {}),
    ...(dependsOn || ownDep?.key ? { dependsOn: dependsOn ?? { key: toKey(ownDep!.key), operator: ownDep!.operator === "not_equals" ? "not_equals" : "equals", value: ownDep!.value } } : {}),
    ...(typeof o.scribeEligible === "boolean" ? { scribeEligible: o.scribeEligible } : {}),
    ...(platform ? { sourceType: rawType } : str(o.sourceType) ? { sourceType: str(o.sourceType) } : {}),
    ...(catalogue ?? str(o.catalogue) ? { catalogue: catalogue ?? str(o.catalogue) } : {}),
  };
  return f;
}

/** Validate untrusted input into a form's fields; throws with a readable message. */
export function cleanFields(v: unknown): FormField[] {
  return importForm(v).fields;
}

/**
 * Parse a field array, a { fields } object, or a full platform form definition.
 * Returns name/description when the input has them, and the keys of fields that were skipped.
 */
export function importForm(v: unknown): { name?: string; description?: string; fields: FormField[]; skipped: string[] } {
  const arr = typeof v === "string" ? JSON.parse(v) : v;
  const obj = arr && typeof arr === "object" && !Array.isArray(arr) ? (arr as Record<string, unknown>) : null;
  const list = Array.isArray(arr) ? arr : Array.isArray(obj?.fields) ? (obj!.fields as unknown[]) : null;
  if (!list) throw new Error("fields must be a JSON array of { key, label, type, intent? } or a form definition with a fields array");
  const sorted = list.every((x) => x && typeof x === "object" && Number.isFinite(Number((x as { position?: unknown }).position)))
    ? [...list].sort((a, b) => Number((a as { position: number }).position) - Number((b as { position: number }).position))
    : list;
  const seen = new Set<string>();
  const skipped: string[] = [];
  const fields: FormField[] = [];
  sorted.forEach((raw, i) => {
    if (!raw || typeof raw !== "object") throw new Error(`field #${i + 1} is not an object`);
    const f = toField(raw as Record<string, unknown>, i);
    if (!f) {
      skipped.push(String((raw as Record<string, unknown>).fieldId ?? i));
      return;
    }
    if (seen.has(f.key)) throw new Error(`duplicate field key "${f.key}"`);
    seen.add(f.key);
    fields.push(f);
  });
  // Drop conditions on fields that aren't in the form (e.g. a skipped derived field).
  for (const f of fields) if (f.dependsOn && !seen.has(f.dependsOn.key)) delete f.dependsOn;
  if (!fields.length) throw new Error("a form needs at least one fillable field");
  if (fields.length > 300) throw new Error("a form can have at most 300 fields");
  const name = str(obj?.displayName) ?? str(obj?.name);
  const description = str(obj?.description) ?? (str(obj?.category) ? `${obj!.category}${str(obj?.name) ? ` · ${obj!.name}` : ""}` : undefined);
  return { name, description, fields, skipped };
}

/** Does `parentValue` make the dependent field visible? */
export function conditionMet(dep: NonNullable<FormField["dependsOn"]>, parentValue: FieldValue) {
  const pv = Array.isArray(parentValue) ? parentValue.join(";") : parentValue;
  const want = dep.value === true ? "yes" : dep.value === false ? "no" : String(dep.value);
  const is = (pv ?? "").toString().trim().toLowerCase() === want.toLowerCase() || (want === "yes" && /^(true|yes)$/i.test(pv ?? "")) || (want === "no" && /^(false|no)$/i.test(pv ?? ""));
  return dep.operator === "equals" ? is : pv != null && !is;
}

/** Make a value fit the field (option value, yes/no, digits) and warn when it can't. */
export function conformValue(f: FormField, v: FieldValue, warnings: string[]): FieldValue {
  if (v == null || Array.isArray(v)) return v;
  if (f.type === "boolean") {
    if (/^(yes|true|y|1|present|on)$/i.test(v)) return "yes";
    if (/^(no|false|n|0|absent|off)$/i.test(v)) return "no";
    warnings.push(`Field "${f.key}" (yes/no) has value "${v}".`);
    return v;
  }
  if (f.type === "select" && f.options?.length) {
    const i = f.options.findIndex((o) => o.toLowerCase() === v.toLowerCase());
    if (i >= 0) return f.options[i];
    const j = (f.optionLabels ?? []).findIndex((l) => l.toLowerCase() === v.toLowerCase());
    if (j >= 0) return f.options[j];
    warnings.push(`Field "${f.key}": "${v}" is not one of its options (${f.options.join(", ")}).`);
    return v;
  }
  if (f.type === "number") {
    const m = v.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
    if (!m) {
      warnings.push(`Field "${f.key}" (number) has value "${v}".`);
      return v;
    }
    const n = Number(m[0]);
    if ((f.min != null && n < f.min) || (f.max != null && n > f.max)) warnings.push(`Field "${f.key}": ${n} is outside ${f.min ?? "…"}–${f.max ?? "…"}.`);
    return m[0];
  }
  return v;
}

/** Example form, seeded by "Add example form" on the Forms page. */
export const EXAMPLE_FORM: { name: string; description: string; fields: FormField[] } = {
  name: "OPD consultation note",
  description: "General outpatient consultation: demographics, history, vitals, diagnosis and plan.",
  fields: [
    { key: "patient_name", label: "Patient name", type: "text", intent: "Full name of the patient as said in the conversation" },
    { key: "age", label: "Age", type: "number", intent: "Patient age in years" },
    { key: "gender", label: "Gender", type: "select", options: ["male", "female", "other"] },
    { key: "chief_complaint", label: "Chief complaint", type: "text", intent: "Main reason for the visit, in a few words", required: true },
    { key: "symptom_duration", label: "Duration of symptoms", type: "text", intent: "How long the main complaint has been present, e.g. '3 days'" },
    { key: "history_of_present_illness", label: "History of present illness", type: "text", intent: "Short summary of how the complaint started and progressed, associated symptoms and relevant negatives" },
    { key: "past_medical_history", label: "Past medical history", type: "list", intent: "Chronic conditions or earlier illnesses, e.g. diabetes, hypertension" },
    { key: "surgical_history", label: "Surgical history", type: "list", intent: "Previous operations with year if said" },
    { key: "known_allergies", label: "Known allergies", type: "list", intent: "Drug or food allergies; 'No known allergies' if the patient explicitly denies having any" },
    { key: "current_medications", label: "Current medications", type: "list", intent: "Medicines the patient already takes before this visit, with dose if said" },
    { key: "family_history", label: "Family history", type: "text", intent: "Relevant illnesses in blood relatives" },
    { key: "smoking_status", label: "Smoking status", type: "select", options: ["never", "former", "current"] },
    { key: "alcohol_use", label: "Alcohol use", type: "text", intent: "How much and how often the patient drinks" },
    { key: "blood_pressure", label: "Blood pressure", type: "text", intent: "Measured blood pressure, e.g. '130/85 mmHg'" },
    { key: "pulse_rate", label: "Pulse rate", type: "number", intent: "Measured pulse in beats per minute" },
    { key: "temperature", label: "Temperature", type: "text", intent: "Measured body temperature with unit" },
    { key: "spo2", label: "SpO2", type: "number", intent: "Oxygen saturation in percent" },
    { key: "weight_kg", label: "Weight (kg)", type: "number" },
    { key: "examination_findings", label: "Examination findings", type: "text", intent: "What the doctor found on physical examination" },
    { key: "provisional_diagnosis", label: "Provisional diagnosis", type: "text", intent: "The doctor's working diagnosis" },
    { key: "investigations_ordered", label: "Investigations ordered", type: "list", intent: "Lab tests or imaging the doctor orders in this visit" },
    { key: "prescribed_medications", label: "Prescribed medications", type: "list", intent: "Each newly prescribed drug with dose, frequency and duration, e.g. 'Paracetamol 650 mg, three times a day, 5 days'" },
    { key: "advice", label: "Advice", type: "list", intent: "Lifestyle, diet or care instructions given to the patient" },
    { key: "follow_up", label: "Follow-up", type: "text", intent: "When the patient should come back, and any condition for returning earlier" },
    { key: "referral", label: "Referral", type: "text", intent: "Specialist or department the patient is referred to" },
  ],
};
