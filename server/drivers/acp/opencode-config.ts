import { isDeepStrictEqual } from "node:util";

/** JSON with comments and trailing commas, as OpenCode reads its config. */
export function parseJsonc(text: string): unknown {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let plain = "";
  let inString = false;
  let hasValue = false;
  let lastCommaAt = -1;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (inString) {
      plain += character;
      if (character === "\\") plain += source[++index] ?? "";
      else if (character === '"') { inString = false; hasValue = true; }
      continue;
    }
    if (character === '"') {
      inString = true;
      lastCommaAt = -1;
      plain += character;
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index += 1;
      if (index < source.length) plain += source[index]!;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      index += 2;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "*" && source[index + 1] === "/") { index += 1; closed = true; break; }
        index += 1;
      }
      if (!closed) return undefined;
      plain += " ";
      continue;
    }
    if (/\s/.test(character)) {
      plain += character;
      continue;
    }
    if (character === ",") {
      lastCommaAt = hasValue ? plain.length : -1;
      plain += character;
      hasValue = false;
      continue;
    }
    if (character === "}" || character === "]") {
      if (lastCommaAt !== -1) plain = plain.slice(0, lastCommaAt) + plain.slice(lastCommaAt + 1);
      lastCommaAt = -1;
      plain += character;
      hasValue = true;
      continue;
    }
    lastCommaAt = -1;
    plain += character;
    hasValue = character !== "{" && character !== "[" && character !== ":";
  }
  try {
    return JSON.parse(plain);
  } catch {
    return undefined;
  }
}

export function parseOpenCodeConfigContent(raw: string | undefined): Record<string, unknown> | null {
  if (!raw?.trim()) return {};
  const parsed = parseJsonc(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/** OpenCode 2.6.4 turns on built-in `automation` tools, `/automation` and its scheduler lease unless `automations` is
 * false in OPENCODE_CONFIG_CONTENT; 2.0.14 ignores unknown keys, while 1.x rejects them. */
export function disableOpenCodeAutomations(env: Record<string, string | undefined>): void {
  const config = parseOpenCodeConfigContent(env.OPENCODE_CONFIG_CONTENT);
  if (!config) return;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, automations: false });
}

const SUBAGENT_DENY_RULE = { action: "subagent", resource: "*", effect: "deny" } as const;
const SUBAGENT_DENY_POLICY = { action: "tool.use", resource: "subagent:*", effect: "deny" } as const;

/** `list` with `entry` once, at its end: in one config text OpenCode's last matching entry wins. */
const endingWith = (list: unknown, entry: object): unknown[] =>
  [...(Array.isArray(list) ? list : []).filter((other) => !isDeepStrictEqual(other, entry)), entry];

/** For the turns of OpenCode 2.3.0 and newer, whose own subagents always run in the background and report through a turn
 * nobody prompted: the driver ends and discards such a turn (opencode-background.ts), so the report never reaches the
 * chat. Older versions keep them: there the result comes back in the turn. The permission rule takes the tool off the
 * model's list, also where a policy in the person's own files allows it (for policies the file read first wins, and this
 * text is read last). The policy refuses the call where an agent of theirs allows the tool, and both hold under Full
 * access and a saved approval. Bots have MausBot's threads for side work. */
export function disableOpenCodeSubagents(env: Record<string, string | undefined>): void {
  const config = parseOpenCodeConfigContent(env.OPENCODE_CONFIG_CONTENT);
  if (!config) return;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    ...config,
    permissions: endingWith(config.permissions, SUBAGENT_DENY_RULE),
    policies: endingWith(config.policies, SUBAGENT_DENY_POLICY),
  });
}
