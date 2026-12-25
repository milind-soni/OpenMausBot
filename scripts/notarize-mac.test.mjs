import { describe, expect, it } from "vitest";

import { notarizeAll } from "./notarize-mac.mjs";

const ID = "ffcfe078-0011-4200-87f7-b949239973e3";
const result = (status) => `Processing complete\n  id: ${ID}\n  status: ${status}\n`;

describe("notarizing the macOS artifacts", () => {
  it("submits every file before any answer comes back, and accepts them all", async () => {
    const waiting = [];
    const run = (args) => new Promise((done) => waiting.push({ args, done }));
    const all = notarizeAll(["a.dmg", "b.dmg", "a.zip", "b.zip"], { run, print: () => {} });
    expect(waiting.map(({ args }) => args)).toEqual(["a.dmg", "b.dmg", "a.zip", "b.zip"].map((file) => ["submit", file, "--wait"]));
    for (const { done } of waiting) done({ code: 0, output: result("Accepted") });
    expect(await all).toEqual([]);
  });

  it("names the one file Apple found invalid, with Apple's log, though notarytool exits 0", async () => {
    const printed = [];
    const run = async ([command, target]) => (command === "log" ? { code: 0, output: '{"issues":["unsigned helper"]}' }
      : { code: 0, output: result(target === "b.dmg" ? "Invalid" : "Accepted") });
    expect(await notarizeAll(["a.dmg", "b.dmg"], { run, print: (text) => printed.push(text) })).toEqual(["b.dmg"]);
    expect(printed.find((text) => text.includes("::error::"))).toMatch(/not Accepted for b\.dmg \(notarytool exit code 0\)[\s\S]*unsigned helper/);
  });

  it("prints Apple's refusal and exit code when there is no submission to look up", async () => {
    const printed = [], asked = [];
    const run = async (args) => { asked.push(args[0]); return { code: 69, output: "HTTP 403: a required agreement is missing\n" }; };
    expect(await notarizeAll(["a.dmg"], { run, print: (text) => printed.push(text) })).toEqual(["a.dmg"]);
    expect(printed.join("\n")).toMatch(/required agreement is missing\n::error::.*exit code 69/);
    expect(asked).toEqual(["submit"]);
  });

  it("refuses to pass with nothing to notarize", async () => {
    await expect(notarizeAll([])).rejects.toThrow("no files to notarize");
  });
});
