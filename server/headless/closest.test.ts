import { describe, expect, it } from "vitest";

import { closest, didYouMean } from "./closest.ts";

const COMMANDS = ["status", "start", "stop", "send", "serve", "setup", "servers", "threads", "bots", "team"];

describe("closest", () => {
  it.each([
    ["staus", ["status"]], ["stauts", ["status"]], ["treads", ["threads"]], ["BOTS", ["bots"]], ["tema", ["team"]],
    ["serv", ["serve", "servers"]], ["thr", ["threads"]],
  ])("reads %s as %j", (typed, meant) => { expect(closest(typed, COMMANDS)).toEqual(meant); });

  it("guesses nothing for a word that is far from all of them, or too short to tell", () => {
    for (const typed of ["dance", "s", "", "x!"]) expect(closest(typed, COMMANDS)).toEqual([]);
  });

  it("reads a name by its beginning, and keeps quiet when many begin so", () => {
    expect(closest("room", ["Room Lead", "Scout"])).toEqual(["Room Lead"]);
    expect(closest("bot", ["Bot 1", "Bot 2", "Bot 3", "Bot 4"])).toEqual([]);
  });

  it("puts what was meant before where the names are", () => {
    expect(didYouMean("Scot", ["Scout", "Mochi"], "openmausbot status lists them")).toBe("did you mean Scout? openmausbot status lists them");
    expect(didYouMean("Nobody", ["Scout"], "openmausbot status lists them")).toBe("openmausbot status lists them");
  });
});
