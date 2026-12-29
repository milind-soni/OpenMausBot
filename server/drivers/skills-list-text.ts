// The skills a bot's MCP servers offer that it has not added yet, as skills_list shows them to a search.
import type { Json } from "./agents-client.ts";

export interface OfferedSkill {
  name: string;
  description: string;
  server: string;
  source: string;
}

function jsonRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function offeredSkills(rows: unknown): OfferedSkill[] {
  return (Array.isArray(rows) ? rows : []).filter(jsonRecord)
    .filter((row) => typeof row.name === "string" && typeof row.server === "string" && typeof row.source === "string")
    .map((row) => ({ name: String(row.name), server: String(row.server), source: String(row.source), description: typeof row.description === "string" ? row.description.replace(/\s+/g, " ").trim().slice(0, 200) : "" }));
}

export function offeredSection(offered: readonly OfferedSkill[]): string {
  if (!offered.length) return "";
  const lines = offered.map((skill) => `- ${skill.name} (from MCP server ${JSON.stringify(skill.server)}; add it with skill_manage action="import" source=${JSON.stringify(skill.source)}): ${skill.description}`);
  return `\n\nNot added yet, served by your MCP servers (the person reviews each import):\n${lines.join("\n")}`;
}
