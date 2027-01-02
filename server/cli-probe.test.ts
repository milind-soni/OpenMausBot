import { expect, it, vi } from "vitest";

import { testCliBinary } from "./cli-probe.ts";
import { MistralVibeAgentDriver } from "./drivers/acp/mistral-vibe.ts";
import { OpenCodeDriver } from "./drivers/acp/opencode-go.ts";

const FULL_PROCESS_TABLE_CLI = "omb-eagain-cli-for-this-test";

const PROBED_VERSIONS: Record<string, string> = {
  "omb-vibe-acp-exe": "vibe-acp.EXE 3.1.2\n",
  "omb-vibe-acp-upper": "VIBE-ACP.EXE 3.1.2\n",
  "omb-vibe-acp-other": "other-cli 1.0\n",
};

const PROBED_FAILURES: Record<string, Error> = {
  "omb-cli-test-timeout": Object.assign(new Error("fixture timeout"), { killed: true }),
  "omb-cli-test-output-limit": Object.assign(new Error("fixture maxBuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
  "omb-cli-test-exit-error": Object.assign(new Error("fixture exit"), { code: 7, stderr: "bad version detail" }),
};

vi.mock("./procs.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./procs.ts")>();
  const execCli: typeof actual.execCli = (cli, args, opts, cb) => {
    const version = PROBED_VERSIONS[cli];
    if (version !== undefined) return cb(null, version);
    const failure = PROBED_FAILURES[cli];
    if (failure) return cb(failure, "");
    if (cli !== FULL_PROCESS_TABLE_CLI) return actual.execCli(cli, args, opts, cb);
    cb(Object.assign(new Error(`spawn ${cli} EAGAIN`), { code: "EAGAIN" }), "");
  };
  return { ...actual, execCli };
});

it("says a data-folder path outside the mounted tool folders cannot start a boxed turn", async () => {
  const cli = "/srv/omb-data/tools/grok/grok";
  const roots = ["tools/npm", "tools/antigravity-acp", "tools/standalone"];
  const result = await testCliBinary(cli, OpenCodeDriver, () => roots);
  expect(result.ok).toBe(false);
  expect(result.message).toContain("tools/npm, tools/antigravity-acp, tools/standalone");
  expect(result.messageCode).toEqual({ code: "cli-outside-box-mounts", params: { cli, roots: roots.join(", ") } });
  const visible = await testCliBinary("omb-vibe-acp-exe", MistralVibeAgentDriver, () => null);
  expect(visible).toEqual({ ok: true, version: "vibe-acp.EXE 3.1.2" });
});

it("offers the install steps for a CLI that is missing, without the server-only download pins", async () => {
  const result = await testCliBinary("omb-missing-cli-for-this-test", OpenCodeDriver);
  expect(result.ok).toBe(false);
  expect(result.install?.command).toEqual({ ...OpenCodeDriver.install?.command, win32: "npm.cmd install -g @opencode/cli" });
  expect(result.messageCode).toEqual({ code: "cli-not-installed-recheck", params: { cli: "omb-missing-cli-for-this-test" } });
  expect(OpenCodeDriver.install?.standalone).toBeDefined();
  expect(result.install).not.toHaveProperty("standalone");
});

it.each([
  ["omb-cli-test-timeout", { code: "cli-version-timeout", params: { cli: "omb-cli-test-timeout", seconds: 10 } }],
  ["omb-cli-test-output-limit", { code: "cli-test-output-limit", params: { cli: "omb-cli-test-output-limit", kilobytes: 64 } }],
  ["omb-cli-test-exit-error", { code: "cli-test-exit-error", params: { cli: "omb-cli-test-exit-error", exitCode: "7", detail: "bad version detail" } }],
])("returns a structured reason when %s cannot report a version", async (cli, messageCode) => {
  const result = await testCliBinary(cli, OpenCodeDriver);
  expect(result.ok).toBe(false);
  expect(result.messageCode).toEqual(messageCode);
});

it("offers no install for a CLI that could not start because the machine is out of processes", async () => {
  const result = await testCliBinary(FULL_PROCESS_TABLE_CLI, OpenCodeDriver);
  expect(result.ok).toBe(false);
  expect(result.message).toContain("There is no room to start another program (EAGAIN)");
  expect(result).not.toHaveProperty("install");
});

it.each([
  ["omb-vibe-acp-exe", "vibe-acp.EXE 3.1.2"],
  ["omb-vibe-acp-upper", "VIBE-ACP.EXE 3.1.2"],
])("accepts %s answering --version as %s (Windows keeps the file name's extension and case)", async (cli, version) => {
  expect(await testCliBinary(cli, MistralVibeAgentDriver)).toEqual({ ok: true, version });
});

it("still rejects another program answering --version through vibe-acp's path", async () => {
  const result = await testCliBinary("omb-vibe-acp-other", MistralVibeAgentDriver);
  expect(result.ok).toBe(false);
  expect(result.message).toBe("`omb-vibe-acp-other` is not Mistral (Vibe)'s CLI: it answered --version as another program.");
  expect(result.messageCode).toEqual({ code: "cli-not-engine", params: { cli: "omb-vibe-acp-other", engineName: "Mistral (Vibe)" } });
});
