import "../testing/scrub-ambient-omb-env.ts";

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { answerTab, offersFor, readWord, SHELLS, type Known, type Shell } from "./complete.ts";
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

const answered = async (argv: readonly string[], from: Known): Promise<string> => {
  let out = "";
  await answerTab(argv, {}, (text) => { out += text; }, from);
  return out;
};
const oneBot = (name: string, title?: string): Known => ({ ...nothing, fleet: async () => ({ bots: [{ id: "b1", name, tasks: [{ threadId: "0a1b2c3d-1111-4111-8111-111111111111", title }] }] }) });
const ASKS: Readonly<Record<Shell, readonly string[]>> = { zsh: ["zsh", "--"], bash: ["bash", "", "--"], fish: ["fish", "--"], powershell: ["powershell", "0"] };

describe("what a shell is told", () => {
  it.each(SHELLS)("%s: nothing that a terminal would act on, whoever wrote it", async (shell) => {
    const hostile = "Hi \u001b\u001b[0m]52;c;SEFDS0VE\u0007 there\u001b[2J";
    expect(await answered([...ASKS[shell], "messages", "--thread", ""], oneBot(hostile, hostile))).toBe(`0a1b2c3d\tHi ]52;c;SEFDS0VE there · Hi ]52;c;SEFDS0VE there\n`);
    for (const name of [hostile, "two\nlines", "Zed\u202egpj.exe", "Zed\u2028two"]) expect(await answered([...ASKS[shell], "messages", ""], oneBot(name))).toBe("");
  });

  it.each(SHELLS)("%s: no name that would be read as an option", async (shell) => {
    for (const typed of ["", "-", "--u"]) expect(await answered([...ASKS[shell], "messages", typed], oneBot("--url=http://127.0.0.1:1"))).not.toContain("127.0.0.1");
  });

  it("nothing that PowerShell could not pass on", async () => {
    const tab = (name: string) => answered(["powershell", "2", "messages"], oneBot(name));
    for (const name of ['say "hi"', "Zed Two\\", "R&D", "a|b", "a>b", "a\u00a0&b", "Zed %CMDCMDLINE:~-1%&calc"]) expect(await tab(name)).toBe("");
    for (const name of ["Sales & Marketing", "O'Brien", "Anna’s helper", "a\\b", "100%"]) expect(await tab(name)).toBe(`${name}\t\n`);
  });

  it("a word is read before its closing quote is typed", () => {
    expect(['"Room Le', "Room\\ Le", "'it", "Zed\\", '"a\\b\\"', "'O'\\''Br"].map(readWord)).toEqual([
      { text: "Room Le", quote: '"' }, { text: "Room Le", quote: "" }, { text: "it", quote: "'" }, { text: "Zed", quote: "" }, { text: 'a\\b"', quote: '"' }, { text: "O'Br", quote: "'" }]);
  });
});

/** Names that do something else on a shell's line, where they are more than text. */
const HOSTILE = ["Room Lead", "O'Brien", "Anna’s helper", 'say "hi"', "日本 語", "voilà là", "a\\b", "#1", "~root", "Zed!", "Zed'", 'Zed"', "Zed\\", "Zed'; touch pwned; '", "Zed’; touch pwned; ’", 'Zed"; touch pwned; "',
  "Zed$(touch pwned)", "Zed`touch pwned`", "Zed; touch pwned", "Zed&touch pwned", "Zed | touch pwned", "Zed > pwned", "Zed<(touch pwned)", "Zed=$(touch pwned)", "Zed:$(touch pwned)", "Zed\u00a0; touch pwned",
  "Zed !! !$ !t", 'Zed"!!', "Zed's !!", "Zed's \"!!\" 'x'", "Zed $HOME ${HOME}", "Zed {a,b} * ? [x]", "Zed ~ = %1 ^a^b", "Zed\u3000two"];
/** The first letters of a name, in every way a person may have begun to type them. */
const begunAs = (name: string): string[] => {
  const [first = "", rest = ""] = /^(\p{L})?(\p{L}*)/u.exec(name)!.slice(1);
  return ["", '"', "'", ...(rest ? [first, `${first}${rest}`, `"${first}${rest}`, `'${first}${rest}`, `${first}"${rest}`, `${first}'${rest}`, `"${first}"${rest}`, `'${first}'${rest}`, `\\${first}${rest}`] : [])];
};

const noted = (folder: string, at: number, what: "asked" | "got"): string[] => {
  const file = join(folder, `${at}.${what}`);
  return existsSync(file) ? readFileSync(file, "utf8").split("\0").slice(0, -1) : [];
};
/** The lines whose command was not given these words, and what a name made on the disk. */
const wrongIn = (folder: string, lines: ReadonlyArray<{ typed: string; words: string[] }>) => [
  ...lines.map((line, at) => ({ ...line, got: noted(folder, at, "got") })).filter(({ words, got }) => !isDeepStrictEqual(words, got)),
  ...readdirSync(folder).filter((file) => /pwned/.test(file)),
];
/** Hundreds of lines, each typed into a shell. */
const SHELL_MS = 60_000;
const here = (program: string): boolean => process.platform !== "win32" && spawnSync(program, ["--version"]).status === 0;

describe.runIf(here("bash"))("a word that Tab ended in bash", () => {
  let folder = "";
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "omb-completion-bash-")); });
  afterEach(() => removeTempDir(folder));

  /** Types into an interactive bash, whose readline and history are the ones a person has. The command notes what it is given, and answers Tab from a file. */
  const type = async (lines: readonly string[]): Promise<void> => {
    const { script } = await runHeadlessCommand(["completion", "bash"], { env: {} }) as { script: string };
    const command = `openmausbot() { if [ "$1" = __complete ]; then printf '%s\\0' "$@" > $n.asked; if [ -f $n.answer ]; then cat $n.answer; fi; else printf '%s\\0' "$@" > $n.got; fi; }`;
    writeFileSync(join(folder, "rc"), `${command}\n${script}`);
    // In a session of its own, so that it cannot take the terminal the tests run in.
    const bash = spawn("bash", ["--rcfile", "rc", "-i"], {
      cwd: folder, detached: true, stdio: ["pipe", "ignore", "ignore"],
      env: { HOME: folder, PATH: process.env.PATH, TERM: "dumb", LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" },
    });
    bash.stdin.end(lines.map((line, at) => `n=${at}\nopenmausbot ${line}`).join(""));
    await once(bash, "close");
  };

  it("is the name and nothing else, however it was begun", async () => {
    const cases = HOSTILE.flatMap((name) => begunAs(name).map((typed) => ({ name, typed })));
    const [clearLine, enter] = ["\u0015", "\n"];
    await type(cases.map(({ typed }) => `messages ${typed}\t${clearLine}`));
    for (const [at, { name }] of cases.entries()) writeFileSync(join(folder, `${at}.answer`), await answered(noted(folder, at, "asked").slice(1), oneBot(name)));
    await type(cases.map(({ typed }) => `messages ${typed}\t${enter}`));
    expect(wrongIn(folder, cases.map(({ name, typed }) => ({ typed, words: ["messages", name] })))).toEqual([]);
  }, SHELL_MS);

  it("is the file and nothing else, or as it was typed", async () => {
    const cases = HOSTILE.flatMap((name) => ["", '"', "'"].map((quote) => ({ name, quote, left: quote === '"' && /[$`]/.test(name) })));
    for (const [at, { name }] of cases.entries()) {
      mkdirSync(join(folder, `in${at}`));
      writeFileSync(join(folder, `in${at}`, name), "");
      writeFileSync(join(folder, `${at}.answer`), ":files\n");
    }
    await type(cases.map(({ quote, left }, at) => `team apply ${quote}in${at}/\t${left ? quote : ""}\n`));
    expect(wrongIn(folder, cases.map(({ name, quote, left }, at) => ({ typed: quote, words: ["team", "apply", `in${at}/${left ? "" : name}`] })))).toEqual([]);
  }, SHELL_MS);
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
  it.runIf(here("fish"))("fish: Tab offers the name with what it is", async () => {
    const script = await saved("fish");
    const asked = join(folder, "fish.asked");
    mkdirSync(join(folder, "fish"));
    writeFileSync(join(folder, "fish", "openmausbot"), `#!/bin/sh\nprintf '%s\\0' "$@" > '${asked}'\nprintf 'Scout Two\\tResearch\\n'\n`, { mode: 0o755 });
    const { stdout, stderr } = spawnSync("fish", ["-c", `source '${script}'; complete -C 'openmausbot run Sc'`], { encoding: "utf8", env: { ...process.env, HOME: folder, PATH: `${join(folder, "fish")}${delimiter}${process.env.PATH}` } });
    expect([stdout.trim(), stderr]).toEqual(["Scout Two\tResearch", ""]);
    expect(readFileSync(asked, "utf8").split("\0").slice(0, -1)).toEqual(["__complete", "fish", "--", "run", "Sc"]);
  });

  it.runIf(here("pwsh"))("powershell: Tab puts the name and nothing else on the line", async () => {
    const work = join(folder, "powershell");
    mkdirSync(work);
    const script = await saved("powershell");
    writeFileSync(join(work, "openmausbot"), `#!/bin/sh\nif [ "$1" = __complete ]; then cat "$AT.answer"; else printf '%s\\0' "$@" > "$AT.got"; fi\n`, { mode: 0o755 });
    const cases: Array<{ at: number; name: string; typed: string }> = [];
    for (const name of HOSTILE) {
      const answer = await answered(["powershell", "2", "messages"], oneBot(name));
      const letters = /^\p{L}*/u.exec(name)![0];
      if (answer) for (const typed of ["", ...(letters ? [letters, `'${letters}`, `"${letters}`] : [])]) {
        writeFileSync(join(work, `${cases.length}.answer`), answer);
        cases.push({ at: cases.length, name, typed });
      }
    }
    writeFileSync(join(work, "cases.json"), JSON.stringify(cases));
    const { stderr } = spawnSync("pwsh", ["-NoProfile", "-Command", `
      Get-Content -Raw '${script}' | Invoke-Expression
      foreach ($case in (Get-Content -Raw cases.json | ConvertFrom-Json)) {
        $env:AT = $case.at
        $line = "openmausbot messages $($case.typed)"
        $found = TabExpansion2 $line $line.Length
        Invoke-Expression $line.Remove($found.ReplacementIndex, $found.ReplacementLength).Insert($found.ReplacementIndex, $found.CompletionMatches[0].CompletionText)
      }`], { cwd: work, encoding: "utf8", env: { ...process.env, HOME: folder, PATH: `${work}${delimiter}${process.env.PATH}` } });
    expect([wrongIn(work, cases.map(({ name, typed }) => ({ typed, words: ["messages", name] }))), stderr]).toEqual([[], ""]);
  }, SHELL_MS);

  it.runIf(spawnSync("zsh", ["--version"]).status === 0)("zsh: parses", async () => {
    const { status, stderr } = spawnSync("zsh", ["-n", await saved("zsh")], { encoding: "utf8" });
    expect([status, stderr]).toEqual([0, ""]);
  });

  it("refuses a shell it has none for", async () => {
    await expect(runHeadlessCommand(["completion", "fihs"], { env: {} })).rejects.toMatchObject({ message: "there is no completion for fihs", hint: expect.stringContaining("did you mean fish?") });
  });
});
