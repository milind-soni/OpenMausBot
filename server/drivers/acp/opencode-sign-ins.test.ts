import { chmodSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { openCodeLoginsFingerprint, openCodeSignIns, parseOpenCodeAuthList, resetOpenCodeSignIns } from "./opencode-sign-ins.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

/** `opencode auth list` from OpenCode 1.18.27 in a scratch home holding a synthetic Go key and a Copilot login, with a provider
 * key set in the environment. */
const PRINTED = [
  "\u001b[0m", "┌  Credentials \u001b[90m/scratch/data/opencode/auth.json", "│",
  "●  OpenCode Go \u001b[90mapi", "│", "●  GitHub Copilot \u001b[90moauth", "│", "└  2 credentials", "",
  "┌  Environment", "│", "●  Anthropic \u001b[90mANTHROPIC_API_KEY", "│", "└  1 environment variable", "",
].join("\n");

describe("OpenCode's own word on its logins", () => {
  it("reads the logins `opencode auth list` names, never a key", () => {
    expect(parseOpenCodeAuthList(PRINTED)).toEqual({ any: true, go: true });
    expect(parseOpenCodeAuthList(PRINTED.replace("●  OpenCode Go \u001b[90mapi\n│\n", "").replace("2 credentials", "1 credentials"))).toEqual({ any: true, go: false });
    expect(parseOpenCodeAuthList("\u001b[0m\n┌  Credentials /x/auth.json\n│\n└  0 credentials\n")).toEqual({ any: false, go: false });
    // A provider key in the environment is not a stored login.
    expect(parseOpenCodeAuthList("┌  Credentials /x/auth.json\n│\n└  0 credentials\n\n┌  Environment\n│\n●  OpenCode Go OPENCODE_API_KEY\n│\n└  1 environment variable\n"))
      .toEqual({ any: false, go: false });
    expect(parseOpenCodeAuthList("Unknown command: auth")).toBeNull();
  });

  describe("asked through the CLI", () => {
    let scratch: string;
    let calls: string;
    let cli: string;
    const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH, HOME: scratch, USERPROFILE: scratch, XDG_DATA_HOME: join(scratch, "data"), OPENCODE_AUTH_CONTENT: "", ...extra });
    // Synthetic fixtures: the fake CLI names them as OpenCode does; this code never reads the file.
    const signIn = (logins: object) => writeFileSync(join(scratch, "data", "opencode", "auth.json"), JSON.stringify(logins));
    const asked = () => readFileSync(calls, "utf8").trim().split("\n").filter((line) => line === "auth list").length;

    beforeEach(() => {
      scratch = mkdtempSync(join(tmpdir(), "omb-opencode-sign-ins-"));
      mkdirSync(join(scratch, "data", "opencode"), { recursive: true });
      calls = join(scratch, "calls");
      writeFileSync(calls, "");
      chmodSync(FAKE_CLI, 0o755);
      cli = join(scratch, "opencode");
      writeFileSync(cli, `#!/bin/sh\necho "$*" >> '${calls}'\nexec '${FAKE_CLI}' "$@"\n`, { mode: 0o755 });
      resetOpenCodeSignIns();
    });
    afterEach(async () => { resetOpenCodeSignIns(); await removeTempDir(scratch); });

    it("asks once per change to the login file", async () => {
      expect(await openCodeSignIns(cli, env())).toEqual({ any: false, go: false });
      signIn({ "opencode-go": { type: "api", key: "fixture-a" } });
      expect(await openCodeSignIns(cli, env())).toEqual({ any: true, go: true });
      expect(await openCodeSignIns(cli, env())).toEqual({ any: true, go: true });
      expect(asked()).toBe(2);
      signIn({ openrouter: { type: "api", key: "fixture-b" } });
      expect(await openCodeSignIns(cli, env())).toEqual({ any: true, go: false });
      expect(await openCodeSignIns(cli, env({ OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { type: "api", key: "fixture-c" } }) }))).toEqual({ any: true, go: true });
      expect(asked()).toBe(4);
      expect(new Set(readFileSync(calls, "utf8").trim().split("\n"))).toEqual(new Set(["--version", "auth list"]));
    });

    it("tells a key rotated in place from the file it replaced, by stat alone", () => {
      const file = join(scratch, "data", "opencode", "auth.json");
      signIn({ "opencode-go": { type: "api", key: "fixture-a" } });
      utimesSync(file, 1000, 1000);
      const before = openCodeLoginsFingerprint(env());
      signIn({ "opencode-go": { type: "api", key: "fixture-b" } });
      utimesSync(file, 1000, 1000);
      expect(openCodeLoginsFingerprint(env())).not.toBe(before);
    });

    it("leaves OpenCode 2 unasked: the file being there stands for a login", async () => {
      signIn({ openrouter: { type: "api", key: "fixture" } });
      expect(await openCodeSignIns(cli, env({ FAKE_ACP_VERSION: "2.6.1" }))).toEqual({ any: true, go: true });
      expect(asked()).toBe(0);
    });

    it("falls back to the file being there when the CLI cannot say", async () => {
      writeFileSync(cli, "#!/bin/sh\necho 'Unknown command: auth' >&2\nexit 1\n", { mode: 0o755 });
      expect(await openCodeSignIns(cli, env())).toEqual({ any: false, go: false });
      signIn({ opencode: { type: "api", key: "fixture" } });
      expect(await openCodeSignIns(cli, env())).toEqual({ any: true, go: true });
    });
  });
});
