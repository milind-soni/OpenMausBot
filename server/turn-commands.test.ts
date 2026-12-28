import { describe, expect, it } from "vitest";

import { SAVE_RUN_AS_SKILL_LINE } from "../shared/learn-request.ts";
import { expandTurnCommand, isTurnCommand } from "./turn-commands.ts";

describe("commands that start a turn of their own", () => {
  it("knows the app's commands from ordinary words", () => {
    for (const text of ["/swarm two parts", "/burst two parts", "/setup", " /setup my inbox", "/design", "/design a login screen", SAVE_RUN_AS_SKILL_LINE]) expect(isTurnCommand(text), text).toBe(true);
    for (const text of ["swarm this", "please /swarm this", "/swarming", "/standup", "hello"]) expect(isTurnCommand(text), text).toBe(false);
  });

  it("expands a command at the start, and one behind a queued line's quote or label", () => {
    expect(expandTurnCommand("/burst X", undefined, false)).toContain("The person used /swarm for this request: X");
    const quoted = expandTurnCommand("Quoted: /swarm X\nCurrent message:\n/swarm X", "/swarm X", false);
    expect(quoted).toMatch(/^Quoted: \/swarm X\nCurrent message:\nThe person used \/swarm for this request: X/);
    expect(expandTurnCommand("[From Ada]\n/design a login screen", "/design a login screen", false)).toBe("[From Ada]\nDesign this on the design canvas: a login screen");
    expect(expandTurnCommand("/design", "/design", false)).toContain("on the design canvas");
    expect(expandTurnCommand("/designer notes", undefined, false)).toBe("/designer notes");
    expect(expandTurnCommand("[From Ada]\n/setup my inbox", "/setup my inbox", false)).toBe("[From Ada]\nSet yourself up for this job: my inbox");
  });

  it("keeps a note that follows a queued command out of its request, whatever step the note names", () => {
    const note = '[OpenMausBot: your step "Bash: cat /swarm X" had run for 60 s]';
    for (const lead of ["", "Quoted: /swarm X\nCurrent message:\n"]) {
      const text = expandTurnCommand(`${lead}/swarm X\n\n${note}`, "/swarm X", false);
      expect(text.startsWith(`${lead}The person used /swarm for this request: X\n\nCall the swarm tool`)).toBe(true);
      expect(text.endsWith(`\n\n${note}`)).toBe(true);
    }
  });

  it("leaves text alone when the person's own line is no command", () => {
    expect(expandTurnCommand("Report:\n/swarm X", undefined, true)).toBe("Report:\n/swarm X");
    expect(expandTurnCommand("Report:\n/swarm X", "what is this?", true)).toBe("Report:\n/swarm X");
  });

  it("offers the save-as-skill rewrite only where skills can be saved", () => {
    expect(expandTurnCommand(SAVE_RUN_AS_SKILL_LINE, SAVE_RUN_AS_SKILL_LINE, false)).toBe(SAVE_RUN_AS_SKILL_LINE);
    expect(expandTurnCommand(SAVE_RUN_AS_SKILL_LINE, SAVE_RUN_AS_SKILL_LINE, true)).toContain("[save as skill]");
  });
});
