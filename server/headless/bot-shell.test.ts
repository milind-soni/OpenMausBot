import { describe, expect, it } from "vitest";

import { personsTerminal } from "./bot-shell.ts";

const tty = { isTTY: true, columns: 80, rows: 24, write: () => true, getColorDepth: () => 24 };

describe("a terminal in a bot's own shell", () => {
  it("is no person's, so the bot reads the plain lines with the ids in them", () => {
    const own = { TERM: "xterm-256color" };
    expect(personsTerminal(tty, own)?.columns()).toBe(80);
    for (const name of ["OMB_ENGINE_TAG", "OMB_COMMS_TOKEN", "OMB_BOT_ID"]) expect(personsTerminal(tty, { ...own, [name]: "0123456789abcdef" }), name).toBeUndefined();
    expect(personsTerminal(tty, { ...own, OMB_DESKTOP_PARENT: "1" })).toBeUndefined();
  });

  it("is none where the stream is none", () => {
    expect(personsTerminal({ ...tty, isTTY: false }, {})).toBeUndefined();
    expect(personsTerminal(tty, { TERM: "dumb" })).toBeUndefined();
  });
});
