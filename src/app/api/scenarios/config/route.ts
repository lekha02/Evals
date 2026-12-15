import { handler } from "@/lib/api";
import { CHALLENGES, scenarioLlm } from "@/lib/scenarios";
import { formFillLlm } from "@/lib/formfill";
import { llmConfigError } from "@/lib/llm";
import { defaultTtsProvider, TTS_PROVIDERS, ttsConfigError, ttsDefaults, type TtsProvider } from "@/lib/tts";

/** Defaults and missing-config warnings for the scenario generator UI. No secrets are returned. */
export const GET = handler(async () => {
  const tts = ttsDefaults();
  const providers = (Object.keys(TTS_PROVIDERS) as TtsProvider[]).map((id) => {
    const d = ttsDefaults(id);
    return { id, label: TTS_PROVIDERS[id], model: d.model, voices: d.voices, error: ttsConfigError(id) };
  });
  return Response.json({
    generationModel: scenarioLlm().model,
    formFillModel: formFillLlm().model,
    ttsModel: tts.model,
    voices: tts.voices,
    ttsProvider: defaultTtsProvider(),
    ttsProviders: providers,
    challenges: Object.entries(CHALLENGES).map(([key, description]) => ({ key, description })),
    errors: [llmConfigError(scenarioLlm(), "Scenario generation")].filter(Boolean),
  });
});
