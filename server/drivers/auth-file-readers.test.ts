// Security: whether Codex or OpenCode holds a login, and whether it changed (warm processes, catalog caches), comes from each
// engine's own CLI (`codex app-server` account/read, `codex login status`, `opencode auth list`) and the login file's stat.
// These files never read a provider's login file, its keychain entry or its login database, nor take a field out of one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DRIVERS = [
  "server/drivers/codex.ts",
  "server/drivers/codex-login.ts",
  "server/drivers/codex-warm.ts",
  "server/drivers/codex-compact.ts",
  "server/drivers/codex-identity.ts",
  "server/drivers/acp/opencode-go.ts",
  "server/drivers/acp/opencode-sign-ins.ts",
];

/** The modules that name the login files: they may stat them (and resolve a linked one) and nothing more. */
const STAT_ONLY = ["server/drivers/codex-login.ts", "server/drivers/acp/opencode-sign-ins.ts"];

const FORBIDDEN: Array<[string, RegExp]> = [
  ["Claude's credentials file", /\.credentials\.json/],
  ["the keychain", /find-generic-password|\bkeychain\b/i],
  ["OpenCode's login database", /opencode\.db|node:sqlite/],
  ["a field of a stored login", /\bauth_mode\b|\baccount_id\b|\b(?:access|refresh|id)_token\b|\.tokens\b|\["(?:access_token|accessToken)"\]/],
  ["logins handed in by environment, parsed", /JSON\.parse\([^)]*OPENCODE_AUTH_CONTENT/],
];

const CONTENT_READERS = /\b(?:readFileSync|readFile|createReadStream|openSync|readSync|readlinkSync)\b/;

/** The code alone: comments say what the code must not do, and say it in these words. */
function code(file: string): string {
  return readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("Codex and OpenCode sign-ins come from their CLIs, not their login files", () => {
  it.each(DRIVERS)("%s takes nothing out of a stored login", (file) => {
    const text = code(file);
    expect(FORBIDDEN.filter(([, pattern]) => pattern.test(text)).map(([what]) => what)).toEqual([]);
  });

  it.each(DRIVERS)("%s names a login file only where it cannot read one", (file) => {
    const text = code(file);
    if (!/auth\.json/.test(text)) return;
    expect(STAT_ONLY).toContain(file);
    expect(text).not.toMatch(CONTENT_READERS);
  });

  it.each(STAT_ONLY)("%s asks the file system for stats and paths alone", (file) => {
    const text = code(file);
    expect([...text.matchAll(/import \{([^}]*)\} from "node:fs(?:\/promises)?"/g)].flatMap((found) => found[1]!.split(",").map((name) => name.trim())).filter(Boolean))
      .toSatisfy((names: string[]) => names.length > 0 && names.every((name) => name === "statSync" || name === "realpathSync"));
    expect(text).not.toMatch(CONTENT_READERS);
  });

  it("the guard sees what it is looking for", () => {
    const planted = [
      "const auth = JSON.parse(text) as { auth_mode?: unknown };", "const account = auth.tokens?.account_id;",
      'execFile("security", ["find-generic-password"]);', "JSON.parse(env.OPENCODE_AUTH_CONTENT)", 'join(root, "opencode.db")',
    ];
    for (const line of planted) expect(FORBIDDEN.some(([, pattern]) => pattern.test(line)), line).toBe(true);
    expect(CONTENT_READERS.test('readFileSync(join(home, "auth.json"), "utf8")')).toBe(true);
  });
});
