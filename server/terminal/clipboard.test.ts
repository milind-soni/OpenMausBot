import { describe, expect, it } from "vitest";

import { person } from "../testing/headless-workspace.ts";
import { copyText } from "./clipboard.ts";

describe("copying to the clipboard", () => {
  const copy = async (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, works: string) => {
    const written: string[] = [];
    const tried: string[] = [];
    const answer = await copyText("Grüße\n你好", { ...person().terminal, write: (text) => { written.push(text); } }, { env, platform, run: async ([program], text) => {
      tried.push(program);
      return program === works && text === "Grüße\n你好";
    } });
    return { answer, tried, written: written.join("") };
  };
  const ASKED = `\u001b]52;c;${Buffer.from("Grüße\n你好").toString("base64")}\u001b\\`;

  it.each<[NodeJS.Platform, works: string, tried: string[]]>([
    ["darwin", "pbcopy", ["pbcopy"]], ["win32", "powershell.exe", ["powershell.exe"]], ["linux", "xclip", ["wl-copy", "xclip"]],
  ])("has the computer's own program do it on %s", async (platform, works, tried) => {
    expect(await copy({}, platform, works)).toEqual({ answer: "copied", tried, written: "" });
  });

  it("asks the terminal where there is no such program, and always over SSH", async () => {
    expect(await copy({}, "linux", "none")).toEqual({ answer: "asked", tried: ["wl-copy", "xclip", "xsel"], written: ASKED });
    expect(await copy({ SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22" }, "darwin", "pbcopy")).toEqual({ answer: "asked", tried: [], written: ASKED });
  });
});
