/**
 * Minimal OpenAI-compatible chat call with json_schema structured output, used by scenario
 * generation and form fill. Same endpoint/key settings as the LLM judge:
 *   key  : <PREFIX>_API_KEY → JUDGE_API_KEY → OPENAI_API_KEY
 *   base : <PREFIX>_BASE_URL → JUDGE_BASE_URL → https://api.openai.com/v1
 *   model: <PREFIX>_MODEL → JUDGE_MODEL (only when JUDGE_BASE_URL is the endpoint) → the default passed in
 */

export type LlmConfig = { model: string; base: string; key: string };

export function llmConfig(prefix: string, defaultModel: string): LlmConfig {
  const env = process.env;
  // With a custom endpoint (e.g. Azure, where the model is a deployment name), reuse the judge's model
  // unless this feature has its own.
  const customBase = !env[`${prefix}_BASE_URL`] && !!env.JUDGE_BASE_URL;
  return {
    model: env[`${prefix}_MODEL`] || (customBase ? env.JUDGE_MODEL : undefined) || defaultModel,
    base: (env[`${prefix}_BASE_URL`] || env.JUDGE_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    key: env[`${prefix}_API_KEY`] || env.JUDGE_API_KEY || env.OPENAI_API_KEY || "",
  };
}

/** Tokens one call used. `output` includes reasoning tokens; `cachedInput` is the part of `input` served from the prompt cache. */
export type Usage = { input: number; cachedInput: number; output: number; estimated?: boolean }; // estimated: backfilled from token counts of the prompt and saved fill, calibrated on real calls (fills made before usage was recorded)

export function llmConfigError(cfg: LlmConfig, what: string) {
  return cfg.key ? null : `${what} needs an OpenAI key: set OPENAI_API_KEY in .env and restart the server.`;
}

/** One chat completion whose reply must match `schema` (strict). Retries 429/5xx/network errors. */
export async function chatJson<T>(
  cfg: LlmConfig,
  opts: { system: string; user: string; schemaName: string; schema: object; temperature?: number; reasoningEffort?: string; timeoutMs?: number; onUsage?: (u: Usage) => void }
): Promise<T> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    response_format: { type: "json_schema", json_schema: { name: opts.schemaName, strict: true, schema: opts.schema } },
  };
  if (opts.temperature != null) body.temperature = opts.temperature;
  if (opts.reasoningEffort) body.reasoning_effort = opts.reasoningEffort;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    try {
      const res = await fetch(`${cfg.base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5 * 60_000),
      });
      const text = await res.text();
      if (!res.ok) {
        const hint = text.includes("DeploymentNotFound")
          ? ` — On Azure OpenAI the model setting must be your deployment name, not the model name (currently ${cfg.model}).`
          : "";
        const err = new Error(`OpenAI HTTP ${res.status}: ${text.slice(0, 400)}${hint}`);
        // Reasoning models (o-series, gpt-5…) only accept the default temperature: retry without it.
        if (res.status === 400 && "temperature" in body && /temperature/i.test(text)) {
          delete body.temperature;
          attempt--;
          continue;
        }
        // Non-reasoning models (gpt-4.1…) reject reasoning_effort, and some models reject a given level: retry without it.
        if (res.status === 400 && "reasoning_effort" in body && /reasoning/i.test(text)) {
          delete body.reasoning_effort;
          attempt--;
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      const json = JSON.parse(text);
      const u = json.usage;
      if (u && opts.onUsage)
        opts.onUsage({ input: u.prompt_tokens ?? 0, cachedInput: u.prompt_tokens_details?.cached_tokens ?? 0, output: u.completion_tokens ?? 0 });
      const choice = json.choices?.[0];
      if (choice?.message?.refusal) throw new Error(`Model refused: ${choice.message.refusal}`);
      if (choice?.finish_reason === "length") throw new Error("Model output was cut off (max tokens reached).");
      return JSON.parse(choice?.message?.content ?? "") as T;
    } catch (e) {
      lastErr = e;
      const m = (e as Error).message ?? "";
      if (m.startsWith("OpenAI HTTP 4") || m.startsWith("Model ")) throw e;
    }
  }
  throw lastErr;
}
