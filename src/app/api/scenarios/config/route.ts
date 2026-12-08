import { handler } from "@/lib/api";
import { CHALLENGES, scenarioLlm } from "@/lib/scenarios";
import { formFillLlm } from "@/lib/formfill";
import { llmConfigError } from "@/lib/llm";
import { ttsConfigError, ttsDefaults } from "@/lib/tts";

/** Defaults and missing-config warnings for the scenario generator UI. No secrets are returned. */
export const GET = handler(async () => {
  const tts = ttsDefaults();
  return Response.json({
    generationModel: scenarioLlm().model,
    formFillModel: formFillLlm().model,
    ttsModel: tts.model,
    voices: tts.voices,
    challenges: Object.entries(CHALLENGES).map(([key, description]) => ({ key, description })),
    errors: [llmConfigError(scenarioLlm(), "Scenario generation"), ttsConfigError()].filter(Boolean),
  });
});
