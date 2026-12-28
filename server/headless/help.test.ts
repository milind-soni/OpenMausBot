import { afterEach, describe, expect, it, vi } from "vitest";

import { lineText, lineWidth } from "../terminal/style.ts";
import { COMMAND_NAMES, optionsOf } from "./args.ts";
import { ABOUT, SERVER_COMMANDS, TOP_LEVEL } from "./command-names.ts";
import { flagsOf, helpLines, helpOn, refuse, serverCommandHelp, shortHelp } from "./help.ts";
import { VERB_HELP } from "./main.ts";

const text = (lines: ReturnType<typeof helpLines>) => lines.map((line) => lineText(line).trimEnd()).join("\n");

afterEach(() => { vi.restoreAllMocks(); });

describe("help", () => {
  it("says something about every command and every action", () => {
    const all = [...COMMAND_NAMES, ...TOP_LEVEL];
    expect(all.filter((name) => !ABOUT[name])).toEqual([]);
    expect(COMMAND_NAMES.filter((name) => !VERB_HELP[name])).toEqual([]);
    expect(Object.keys(ABOUT).filter((name) => !all.includes(name))).toEqual([]);
    // Two of them print a help of their own.
    for (const command of Object.keys(SERVER_COMMANDS).filter((name) => !["config", "sentinel"].includes(name))) expect(helpOn(command), command).toMatch(new RegExp(`^openmausbot ${command} .*\\n(?: {10,}.*\\n)*  \\S`));
  });

  it("names every option a command takes", () => {
    const everywhere = ["url", "port", "token-file", "json", "quiet", "help"];
    const otherSpellings = ["section", "instance", "name"];
    const target = ["bot", "channel", "thread"];
    for (const command of COMMAND_NAMES) {
      const said = [command, command.split(" ")[0]!, ...(command.startsWith("platform") ? ["platform provision"] : [])].map((name) => VERB_HELP[name]).join(" ");
      const unsaid = [...optionsOf(command).keys()].filter((option) => ![...everywhere, ...otherSpellings, ...target].includes(option) && !said.includes(`--${option}`));
      expect(unsaid, command).toEqual([]);
    }
  });

  it("fits any window, and breaks a command only between its parts", () => {
    for (const columns of [30, 60, 100, 200]) {
      for (const help of [...Object.values(VERB_HELP), ...Object.keys(SERVER_COMMANDS).map((name) => serverCommandHelp(name)!)]) for (const line of helpLines(help, columns)) expect(lineWidth(line)).toBeLessThanOrEqual(columns);
      for (const line of shortHelp("openmausbot", columns)) expect(lineWidth(line)).toBeLessThanOrEqual(columns);
    }
    expect(text(helpLines(VERB_HELP.wait!, 70)).split("\n\n")[0]).toMatchInlineSnapshot(`
      " openmausbot wait TARGET [--for job|turn] [--timeout 30m]
           [--on-input …] [--on-timeout …] [--strict] [--since MS]"
    `);
  });

  it("knows the options of the server's own commands", () => {
    expect(flagsOf("serve")).toEqual(expect.arrayContaining(["port", "lan", "tunnel"]));
    expect(flagsOf("nothing")).toEqual([]);
  });

  it("answers a wrong word with the one that was meant", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(refuse('unknown command "staus"', ["staus"])).toBe(2);
    expect(refuse('unknown argument "--prot"', ["serve", "--prot", "1"])).toBe(2);
    expect(refuse('unknown command "dance"', ["dance"])).toBe(2);
    expect(said.mock.calls.flat()).toEqual([
      'unknown command "staus"\nDid you mean openmausbot status?\nAll commands and options: openmausbot --help',
      'unknown argument "--prot"\nDid you mean --port?\nAll commands and options: openmausbot --help',
      'unknown command "dance"\nAll commands and options: openmausbot --help']);
  });
});
