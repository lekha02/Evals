import { HttpError } from "./api";
import { isEnvName } from "./envName";
import { PROVIDERS, type Provider } from "./schemas";

export function cleanModelInput(body: Record<string, unknown>) {
  if (!body.name || typeof body.name !== "string") throw new HttpError(400, "name is required");
  if (!PROVIDERS.includes(body.provider as never)) throw new HttpError(400, "invalid provider");
  let options = body.options ?? {};
  if (typeof options === "string") {
    try {
      options = options.trim() ? JSON.parse(options) : {};
    } catch {
      throw new HttpError(400, "options must be valid JSON");
    }
  }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const keyEnv = str("apiKeyEnv");
  if (keyEnv && !isEnvName(keyEnv)) {
    throw new HttpError(
      400,
      "\"API key env var\" must be the NAME of a variable in your .env file (e.g. ELEVENLABS_API_KEY), not the key itself. Put the key in .env as ELEVENLABS_API_KEY=sk_... and restart the server."
    );
  }
  return {
    name: str("name"),
    provider: body.provider as Provider,
    modelId: str("modelId"),
    baseUrl: str("baseUrl"),
    apiKeyEnv: str("apiKeyEnv"),
    language: str("language"),
    prompt: str("prompt"),
    notes: str("notes"),
    options,
  };
}
