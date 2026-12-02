import { handler } from "@/lib/api";
import { isEnvName } from "@/lib/envName";
import { cleanModelInput } from "@/lib/modelInput";
import { AsrModel } from "@/lib/schemas";

export const GET = handler(async () => {
  const models = await AsrModel.find().sort({ createdAt: -1 }).lean();
  return Response.json(
    models.map((m) => {
      const invalid = Boolean(m.apiKeyEnv) && !isEnvName(m.apiKeyEnv);
      return {
        ...m,
        apiKeyEnv: invalid ? "" : m.apiKeyEnv,
        apiKeyEnvInvalid: invalid,
        apiKeySet: !invalid && Boolean(m.apiKeyEnv) && Boolean(process.env[m.apiKeyEnv]),
      };
    })
  );
});

export const POST = handler(async (req: Request) => {
  const m = await AsrModel.create(cleanModelInput(await req.json()));
  return Response.json(m, { status: 201 });
});
