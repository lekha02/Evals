import { handler, HttpError } from "@/lib/api";
import { EXAMPLE_FORM, importForm } from "@/lib/forms";
import { FormTemplate } from "@/lib/schemas";

export const GET = handler(async () => {
  return Response.json(await FormTemplate.find().sort({ createdAt: -1 }).lean());
});

/**
 * Create a form. body is one of:
 *   { name, description?, fields }      fields in the simple format, a platform fields array, or a whole definition
 *   { definition: <platform form JSON> , name?, description? }   e.g. nurse_admission_assessment_v1.json
 *   { example: true }                   adds the example OPD form
 * Platform fields that can't be dictated (read_only_derived, signature) are skipped and listed in `skipped`.
 */
export const POST = handler(async (req: Request) => {
  const body = await req.json();
  const src = body.example ? EXAMPLE_FORM : body;
  let parsed;
  try {
    parsed = importForm(src.definition ?? src.fields);
  } catch (e) {
    throw new HttpError(400, `Invalid fields: ${(e as Error).message}`);
  }
  const name = String(src.name ?? "").trim() || parsed.name;
  if (!name) throw new HttpError(400, "name is required");
  const f = await FormTemplate.create({ name, description: String(src.description ?? parsed.description ?? ""), fields: parsed.fields });
  return Response.json({ ...f.toObject(), skipped: parsed.skipped }, { status: 201 });
});
