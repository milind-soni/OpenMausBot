import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { contextLookup, contextRequestLine } from "./context-command.ts";
import { addHeldSecretScrubber } from "./redact.ts";

const posix = it.skipIf(process.platform === "win32");
const command = (script: string) => [process.execPath, "-e", script];
const lookup = (direct: unknown, timeout?: number) => contextLookup(JSON.stringify({ bot: { direct } }), timeout)!;

it("is off by default and ignores malformed configuration", () => {
  for (const input of [undefined, "", "null", "[]", "{"]) expect(contextLookup(input)).toBeUndefined();
  if (process.platform === "win32") expect(contextLookup("{}")).toBeUndefined();
});

posix("sends scrubbed stdin literally without a shell or inherited credentials", async () => {
  vi.stubEnv("DEMO_SECRET", "hidden");
  const remove = addHeldSecretScrubber(text => text.replaceAll("private-value", "[hidden]"));
  try {
    const script = 'console.log(process.env.DEMO_SECRET, require("fs").readFileSync(0,"utf8").trim(), "private-value")';
    const result = await lookup(command(script))("bot", "$(whoami) private-value");
    expect(result).toContain("undefined $(whoami) [hidden] [hidden]");
  } finally {
    remove();
    vi.unstubAllEnvs();
  }
});

posix("keeps direct and room grants separate", async () => {
  const config = { bot: { direct: command("console.log('private')"), rooms: { alpha: command("console.log('public')") } } };
  const run = contextLookup(JSON.stringify(config))!;
  expect(await run("bot", "question")).toContain("private");
  expect(await run("bot", "question", "alpha")).toContain("public");
  expect(await run("bot", "question", "beta")).toBe("");
  expect(await run("other", "question")).toBe("");
  expect(await run("bot", "a".repeat(65537))).toBe("");
});

posix("discards partial output and rejects shell strings and relative commands", async () => {
  for (const argv of [command("console.log('partial');process.exitCode=1"), command("console.log('é'.repeat(4200))"),
    command("console.log(' ')"), "echo hello", ["echo", "hello"], ["/missing/lookup"], ["/bin/echo", null], ["/bin/echo", "\0"]]) {
    expect(await lookup(argv)("bot", "question")).toBe("");
  }
});

posix("kills descendants holding stdout after the parent exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-context-"));
  try {
    const file = join(dir, "late");
    const delayed = 'setTimeout(() => require("fs").writeFileSync(' + JSON.stringify(file) + ', "x"), 900)';
    const script = 'require("child_process").spawn(process.execPath, ["-e", ' + JSON.stringify(delayed) + '], {stdio:"inherit"}).unref();console.log("partial")';
    expect(await lookup(command(script), 450)("bot", "question")).toBe("");
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses only the initiating line of a queued goal, while it remains active", () => {
  const controller = new AbortController();
  const goal = { messageId: "one", signal: controller.signal };
  const first = { id: "one", role: "user", kind: "text", text: "start a goal" };
  const next = { ...first, id: "two", text: "unrelated private details" };
  expect(contextRequestLine(goal, [first, next])).toBe(first);
  expect(contextRequestLine(goal, [next])).toBeUndefined();
  expect(contextRequestLine(goal, [{ ...first, role: "bot" }])).toBeUndefined();
  controller.abort();
  expect(contextRequestLine(goal, [first, next])).toBeUndefined();
});
