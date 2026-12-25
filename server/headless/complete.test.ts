import "../testing/scrub-ambient-omb-env.ts";

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { answerTab, offersFor, quotedForBash, SHELLS, unquoted, type Known, type Shell } from "./complete.ts";
import { runHeadlessCommand } from "./main.ts";

const known: Known = {
  fleet: async () => ({
    bots: [{ id: "b1", name: "Scout", title: "Research", busy: true, section: "Growth", tasks: [{ threadId: "0a1b2c3d-1111-4111-8111-111111111111", title: "Prices", updatedAt: 1 }, { threadId: "9f8e7d6c-1111-4111-8111-111111111111", updatedAt: 2 }] },
      { id: "b2", name: "Room Lead", tasks: [] }, { id: "b3", name: "Gone", hidden: true }],
    groups: [{ id: "g1", name: "Launch", tasks: [] }, { id: "g2", name: "Private", dm: true }], sections: ["Growth", "Product"],
  }),
  models: async () => [{ instanceId: "claude", models: { options: [{ id: "sonnet", label: "Sonnet 5.6" }, { id: "old", label: "Old", older: true }] } }],
  servers: () => [{ name: "studio", label: "Studio", url: "https://studio.example" }],
};
const nothing: Known = { fleet: async () => { throw new Error("not reachable"); }, models: async () => { throw new Error("not reachable"); }, servers: () => [] };
const offered = async (line: string, from: Known = known) => {
  const offers = await offersFor(line.split(" "), from);
  return typeof offers === "string" ? offers : offers.map((offer) => offer.value);
};

describe("what Tab offers", () => {
  it.each([
    ["sta", ["status", "start"]], ["help threads arch", ["archive"]], ["bots pau", ["pause"]], ["service ", ["install", "uninstall"]],
    ["run --w", ["--wait"]], ["run --wait ", ["job", "turn", "none"]], ["wait --for ", ["job", "turn"]], ["serve --por", ["--port"]], ["run Scout --wait job --wa", []],
    ["run ", ["Scout", "Room Lead", "Launch"]], ["run r", ["Room Lead"]], ["run --bot ", ["Scout", "Room Lead"]], ["run --bot Scout ", []], ["send --channel ", ["Launch"]],
    ["stop Scout ", ["Room Lead"]], ["new-channel x --members Scout,", ["Scout,Room Lead"]], ["new-bot x --team ", ["Growth", "Product"]],
    ["threads delete Scout ", ["9f8e7d6c", "0a1b2c3d"]], ["threads delete Scout 9f8e7d6c ", ["0a1b2c3d"]], ["messages --thread 0a", ["0a1b2c3d"]],
    ["set-model Scout --model ", ["claude/sonnet"]], ["use ", ["studio"]], ["engine set open", ["openai", "openrouter", "openai-compatible"]], ["completion z", ["zsh"]],
    ["run Scout --message-file ", "files"], ["export Scout --out ", "files"], ["run Scout x --export ", "folders"], ["team apply ", "files"],
    ["run Scout ", []], ["dance ", []], ["models ", ["claude"]],
  ])("%s → %j", async (line, values) => { expect(await offered(line)).toEqual(values); });

  it("still offers what needs no server when there is none", async () => {
    expect(await offered("run --wait t", nothing)).toEqual(["turn"]);
    const out: string[] = [];
    expect(await answerTab(["zsh", "--", "run", ""], { OPENMAUSBOT_URL: "http://127.0.0.1:1" }, (text) => out.push(text))).toBe(0);
    expect(out.join("")).toBe("");
  });

  it("takes the number of words from PowerShell, which passes neither an empty last one nor a -- to a script", async () => {
    const out: string[] = [];
    await answerTab(["powershell", "2", "completion"], {}, (text) => out.push(text));
    expect(out.join("").split("\n").map((line) => line.split("\t")[0])).toEqual([...SHELLS, ""]);
  });
});

describe("a name on a shell's line", () => {
  const names = ["Room Lead", "O'Brien", 'say "hi"', "$(touch pwned)", "`id`", "a\\b", "x;y&z|w", "*?[x]{1}", "~root", "#1", "日本 語"];
  const bash = spawnSync("bash", ["--version"]).status === 0;

  it.runIf(bash)("reaches the command as it is, however the word was begun, and never runs", () => {
    for (const name of names) {
      for (const [open, close] of [["", ""], ['"', '"'], ["'", "'"]] as const) {
        const line = `${open}${quotedForBash(name, open)}${close}`;
        const { stdout, stderr } = spawnSync("bash", { input: `printf %s ${line}`, encoding: "utf8" });
        expect([stdout, stderr], line).toEqual([name, ""]);
        expect(unquoted(line)).toBe(name);
      }
    }
  });

  it("is read before its closing quote is typed", () => {
    expect([unquoted('"Room Le'), unquoted("Room\\ Le"), unquoted("'it")]).toEqual(["Room Le", "Room Le", "it"]);
  });
});

describe("the script for a shell", () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-completion-"));
  afterAll(() => removeTempDir(folder));
  const saved = async (shell: Shell): Promise<string> => {
    const { script } = await runHeadlessCommand(["completion", shell], { env: {} }) as { script: string };
    const file = join(folder, `openmausbot.${shell}`);
    writeFileSync(file, script);
    return file;
  };

  it.each(SHELLS)("%s: asks the command it completes", async (shell) => {
    expect(readFileSync(await saved(shell), "utf8")).toContain(`__complete ${shell}`);
  });

  // One value with a space, asked for as `openmausbot run Sc` and Tab.
  const TAB: ReadonlyArray<{ shell: Shell; program: string; press(script: string): string[]; count?: string; offered: string }> = [
    { shell: "bash", program: "bash", offered: "Scout Two", press: (script) => ["-c", `source '${script}'; COMP_WORDS=(openmausbot run Sc); COMP_CWORD=2; _openmausbot; printf '%s\\n' "\${COMPREPLY[@]}"`] },
    { shell: "fish", program: "fish", offered: "Scout Two\tResearch", press: (script) => ["-c", `source '${script}'; complete -C 'openmausbot run Sc'`] },
    { shell: "powershell", program: "pwsh", offered: "'Scout Two'", count: "2",
      press: (script) => ["-NoProfile", "-Command", `Get-Content -Raw '${script}' | Invoke-Expression; (TabExpansion2 'openmausbot run Sc' 18).CompletionMatches | ForEach-Object CompletionText`] },
  ];
  for (const { shell, program, press, count, offered } of TAB) {
    it.runIf(process.platform !== "win32" && spawnSync(program, ["--version"]).status === 0)(`${shell}: Tab puts the offered name on the line`, async () => {
      const script = await saved(shell);
      const [bin, asked] = [join(folder, shell), join(folder, `${shell}.asked`)];
      mkdirSync(bin);
      writeFileSync(join(bin, "openmausbot"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${asked}'\nprintf 'Scout Two\\tResearch\\n'\n`, { mode: 0o755 });
      const { stdout, stderr } = spawnSync(program, press(script), { encoding: "utf8", env: { ...process.env, HOME: folder, PATH: `${bin}${delimiter}${process.env.PATH}` } });
      expect([stdout.trim(), stderr]).toEqual([offered, ""]);
      expect(readFileSync(asked, "utf8").trim().split("\n")).toEqual(["__complete", shell, count ?? "--", "run", "Sc"]);
    });
  }

  it.runIf(spawnSync("zsh", ["--version"]).status === 0)("zsh: parses", async () => {
    const { status, stderr } = spawnSync("zsh", ["-n", await saved("zsh")], { encoding: "utf8" });
    expect([status, stderr]).toEqual([0, ""]);
  });

  it("refuses a shell it has none for", async () => {
    await expect(runHeadlessCommand(["completion", "fihs"], { env: {} })).rejects.toMatchObject({ message: "there is no completion for fihs", hint: expect.stringContaining("did you mean fish?") });
  });
});
