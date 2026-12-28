// Security: plan usage comes only from each engine's own CLI or SDK. These files never read a provider's stored login,
// never ask the keychain for one, and never call a provider's usage endpoint with its token.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const READERS = [
  "server/plan-usage.ts",
  "server/claude-usage-models.ts",
  "server/codex-credits.ts",
  "server/antigravity-usage.ts",
  "server/engine-limits.ts",
  "server/limit-resets.ts",
  "server/routes/engine-limits.ts",
  "server/drivers/codex-identity.ts",
  "server/drivers/claude-sign-in.ts",
  "server/drivers/acp/opencode-usage.ts",
];

const FORBIDDEN: Array<[string, RegExp]> = [
  ["Claude's credentials file", /\.credentials\.json/],
  ["the keychain", /find-generic-password|Claude Code-credentials|\bkeychain\b/i],
  ["an auth.json", /auth\.json|oauth_creds|OPENCODE_AUTH_CONTENT/],
  ["OpenCode's login database", /opencode\.db|node:sqlite/],
  ["Claude's OAuth usage endpoint", /api\/oauth\/usage|oauth-2025-04-20|claudeAiOauth/],
  ["ChatGPT's usage endpoint", /backend-api\/wham|ChatGPT-Account-Id/],
  ["a token from a stored login", /[.?]\s*(access_token|accessToken|refresh_token)\b|\["(access_token|accessToken)"\]/],
];

/** The code alone: comments say what the code must not do, and say it in these words. */
function code(file: string): string {
  return readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("plan usage reads through the engines' own CLIs", () => {
  it.each(READERS)("%s reads no stored login and calls no usage endpoint with a token", (file) => {
    const text = code(file);
    expect(FORBIDDEN.filter(([, pattern]) => pattern.test(text)).map(([what]) => what)).toEqual([]);
  });

  it("plan-usage.ts reads no file and starts no process of its own", () => {
    const text = code("server/plan-usage.ts");
    expect(text).not.toMatch(/from "node:(fs|fs\/promises|child_process|os)"/);
    expect(text).not.toMatch(/\bexecFile\b|\bspawn\b|\breadFileSync\b/);
  });

  it("the guard sees what it is looking for", () => {
    const planted = ['const path = join(dir, ".credentials.json");', 'execFile("security", ["find-generic-password"]);', 'fetch("https://chatgpt.com/backend-api/wham/usage")', "const token = root.tokens?.access_token;"];
    for (const line of planted) expect(FORBIDDEN.some(([, pattern]) => pattern.test(line)), line).toBe(true);
  });
});
