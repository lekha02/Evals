/**
 * Skills: versioned instruction files in ./skills/<name>/SKILL.md (Agent Skills format: YAML frontmatter with
 * name, description and metadata.version, then the instructions in Markdown). The body is sent to the model
 * as its system prompt, so the prompt lives in one reviewable file instead of a string in the code.
 * next.config.ts includes ./skills in the server bundle (outputFileTracingIncludes).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

export type Skill = { name: string; description: string; version: string; instructions: string };

const cache = new Map<string, Skill>();

export function loadSkill(name: string): Skill {
  const hit = cache.get(name);
  if (hit && process.env.NODE_ENV === "production") return hit;
  const file = path.join(process.cwd(), "skills", name, "SKILL.md");
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`Skill ${name}: ${file} has no YAML frontmatter`);
  const [, head, body] = m;
  const field = (k: string) => new RegExp(`^\\s*${k}:\\s*"?([^"\\n]*)"?\\s*$`, "m").exec(head)?.[1]?.trim() ?? "";
  const skill: Skill = { name: field("name") || name, description: field("description"), version: field("version") || "0", instructions: body.trim() };
  cache.set(name, skill);
  return skill;
}
