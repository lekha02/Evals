/**
 * List prices for the cost-per-minute estimate on the dashboard (USD).
 *
 *   LLM_PRICES                 per fill model, USD per 1M tokens: input/cachedInput/output, comma-separated, e.g.
 *                              "gpt-5.4=2.5/0.25/15,my-azure-deployment=1/0.05/5". Overrides/extends the defaults below
 *                              (on Azure, list your deployment names here).
 *   ELEVENLABS_STT_USD_PER_HOUR  ElevenLabs Scribe batch transcription, USD per audio hour (default 0.20).
 *
 * Defaults are OpenAI / ElevenLabs list prices as of Dec 2026 (standard tier, prompts under 272K tokens).
 * Check them against the providers' pricing pages; they change.
 */
import type { Usage } from "./llm";

export type LlmPrice = { input: number; cachedInput: number; output: number }; // USD per 1M tokens

const DEFAULT_LLM_PRICES: Record<string, LlmPrice> = {
  "gpt-5.4": { input: 2.5, cachedInput: 0.25, output: 15 },
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-5.4-nano": { input: 0.2, cachedInput: 0.02, output: 1.25 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, output: 5 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-4.1": { input: 2, cachedInput: 0.5, output: 8 },
  "gpt-4.1-mini": { input: 0.4, cachedInput: 0.1, output: 1.6 },
};
const DEFAULT_ELEVENLABS_STT_PER_HOUR = 0.2;

export function llmPrices(): Record<string, LlmPrice> {
  const out = { ...DEFAULT_LLM_PRICES };
  for (const entry of (process.env.LLM_PRICES ?? "").split(",")) {
    const [name, spec] = entry.split("=").map((x) => x?.trim());
    if (!name || !spec) continue;
    const [input, cachedInput, output] = spec.split("/").map(Number);
    if ([input, output].some((x) => !Number.isFinite(x))) continue;
    out[name] = { input, output, cachedInput: Number.isFinite(cachedInput) ? cachedInput : input };
  }
  return out;
}

export const elevenLabsSttPerMinute = () => {
  const h = Number(process.env.ELEVENLABS_STT_USD_PER_HOUR);
  return (Number.isFinite(h) && h > 0 ? h : DEFAULT_ELEVENLABS_STT_PER_HOUR) / 60;
};

/** USD for the given tokens at a price; cached input tokens are billed at the cached rate. */
export function llmCost(u: Usage, p: LlmPrice) {
  const cached = Math.min(u.cachedInput, u.input);
  return ((u.input - cached) * p.input + cached * p.cachedInput + u.output * p.output) / 1e6;
}
