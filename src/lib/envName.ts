/** A valid env var NAME like ELEVENLABS_API_KEY (uppercase letters, digits, underscores). */
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export function isEnvName(s: string | null | undefined) {
  return !!s && ENV_NAME_RE.test(s) && s.length <= 64;
}
