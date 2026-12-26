// A token or key given to a command the wrong way is refused in words that say what to fix and never show it.
import "./testing/scrub-ambient-omb-env.ts";

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runPair, runSessions, type CliOptions } from "./cli.ts";
import { whyUnread } from "./given-token.ts";
import { runHeadless } from "./headless/main.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const TOKEN = `omb_sess_${"Ab3-_".repeat(8)}xyz`;
const dir = mkdtempSync(join(tmpdir(), "omb-given-token-"));
const file = (name: string, text: string) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const MISTAKES: Array<[what: string, given: string, told: string]> = [
  ["a comment on line two", file("noted", `${TOKEN}\n# for the server\n`), "has more than one line; keep only the token in it"],
  ["a carriage return inside", file("returned", `${TOKEN}\r${TOKEN}\n`), "has more than one line; keep only the token in it"],
  ["something beside the token", file("named", `token=${TOKEN}\n`), "does not hold a MausBot token (omb_…)"],
  ["an empty file", file("empty", "\n"), "is empty"],
  ["a missing file", join(dir, "missing"), "could not be read (not found)"],
  ["the token in place of the file", TOKEN, "could not be read (not found)"],
];

const said: string[] = [];
const requests = vi.fn(async () => { throw new Error("no request goes out with such a token"); });
beforeEach(() => {
  said.length = 0;
  requests.mockClear();
  vi.stubGlobal("fetch", requests);
  for (const stream of ["log", "error"] as const) vi.spyOn(console, stream).mockImplementation((...line: unknown[]) => { said.push(line.join(" ")); });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => removeTempDir(dir));

const classic = (run: (options: CliOptions) => Promise<number>) => (tokenFile: string) =>
  run({ command: "pair", port: 18452, dataDir: dir, tailscale: false, tunnel: false, client: false, pair: true, json: false, tokenFile });
const headless = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  runHeadless([...args, "--url", "http://127.0.0.1:18452"], { env, io: { out: (text) => said.push(text), err: (text) => said.push(text), readStdin: async () => "" } });

describe.each<[string, (given: string) => Promise<number>]>([
  ["pair", classic(runPair)],
  ["devices", classic(runSessions)],
  ["status", (given) => headless(["status", "--token-file", given])],
  ["status --json", (given) => headless(["status", "--json", "--token-file", given])],
])("%s --token-file", (_command, run) => {
  it.each(MISTAKES)("%s", async (_what, given, told) => {
    expect(await run(given)).toBe(2);
    expect(said.join("\n")).toContain(`the file given with --token-file ${told}`);
    expect(said.join("\n")).not.toContain(TOKEN);
    expect(requests).not.toHaveBeenCalled();
  });
});

it("OPENMAUSBOT_TOKEN with a line break inside", async () => {
  expect(await headless(["status"], { OPENMAUSBOT_TOKEN: `${TOKEN}\n# for the server` })).toBe(2);
  expect(said.join("\n")).toContain("OPENMAUSBOT_TOKEN has a space, a line break or another character that no token has");
  expect(said.join("\n")).not.toContain(TOKEN);
  expect(requests).not.toHaveBeenCalled();
});

it("says why a file can't be read, never which", () => {
  const refused = (code: string) => whyUnread(Object.assign(new Error(`${code}: ${TOKEN}`), { code, path: TOKEN }));
  expect(["ENOENT", "EACCES", "EPERM", "EISDIR"].map(refused)).toEqual(["not found", "no permission", "no permission", "EISDIR"]);
  expect(whyUnread(new Error(TOKEN))).toBe("error");
});
