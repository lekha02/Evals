import { handler, HttpError } from "@/lib/api";
import { Dataset } from "@/lib/schemas";

export const GET = handler(async () => {
  return Response.json(await Dataset.find().sort({ createdAt: -1 }).lean());
});

export const POST = handler(async (req: Request) => {
  const body = await req.json();
  if (!body.name?.trim()) throw new HttpError(400, "name is required");
  const d = await Dataset.create({
    name: body.name.trim(),
    description: body.description ?? "",
    language: body.language || "en",
  });
  return Response.json(d, { status: 201 });
});
