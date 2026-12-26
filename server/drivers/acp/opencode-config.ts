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

const SUBAGENT_DENY_POLICY = { action: "tool.use", resource: "subagent:*", effect: "deny" } as const;

/** OpenCode 2.3+ subagents always run in the background and report through a turn nobody prompted; the ACP driver ends
 * and discards woken turns, so the report never reaches a bot turn and the fork/delete races OpenCode's own execution
 * records. A `tool.use` policy deny overrides Full access and saved approvals, steering bots to MausBot's own threads. */
export function disableOpenCodeSubagents(env: Record<string, string | undefined>): void {
  const config = parseOpenCodeConfigContent(env.OPENCODE_CONFIG_CONTENT);
  if (!config) return;
  const policies = Array.isArray(config.policies) ? [...config.policies] : [];
  const denied = policies.some((entry) => entry !== null && typeof entry === "object" &&
    (entry as Record<string, unknown>).action === SUBAGENT_DENY_POLICY.action &&
    (entry as Record<string, unknown>).resource === SUBAGENT_DENY_POLICY.resource &&
    (entry as Record<string, unknown>).effect === SUBAGENT_DENY_POLICY.effect);
  if (!denied) policies.push({ ...SUBAGENT_DENY_POLICY });
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, policies });
}
