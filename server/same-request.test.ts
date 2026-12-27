import { describe, expect, it } from "vitest";

import { sameRequest, sameWords } from "./same-request.ts";

describe("whether two requests to one bot ask the same thing", () => {
  it("reads a question passed on twice, in other case, punctuation or spacing, as one", () => {
    expect(sameRequest(
      "How many days would the database migration to the new hosting provider take, roughly?",
      "how many DAYS would the database migration to the new hosting provider take   roughly",
    )).toBe(true);
    expect(sameRequest(
      "Standing rule from the person, decided today: put reminders in the task app, never in the calendar.",
      "Standing rule from the person (decided today): put reminders in the task app - never in the calendar!",
    )).toBe(true);
  });

  const ASK = "How many days would the database migration to the new hosting provider take, roughly?";
  it.each([
    ["one word for another", ASK, "How many days would the database migration to the new hosting provider cost, roughly?"],
    ["another subject", "Please draft the reply to the customer about the late invoice and send it to me first.",
      "Please draft the reply to the customer about the refund and send it to me first."],
    ["a word more", ASK, "How many days would the database migration to the new hosting provider not take, roughly?"],
    ["a number", ASK, "How many days would the database migration to the 2 new hosting providers take, roughly?"],
    ["digits run together", `${ASK} 5-6`, `${ASK} 56`],
  ])("keeps two requests apart that differ by %s, however alike they read", (_name, asked, other) => {
    expect(sameRequest(asked, other)).toBe(false);
  });

  it("never joins short requests, which mean different things in different conversations", () => {
    expect(sameRequest("Any update on this one?", "Any update on this one?")).toBe(false);
    expect(sameRequest("", "")).toBe(false);
  });

  it.each([
    ["currency", "$100", "€100"],
    ["sign", "+100", "-100"],
    ["signed currency", "$100", "-$100"],
    ["comparison", ">= 100", "<= 100"],
    ["percentage", "5%", "5"],
    ["decimal separator", "1.5", "1,5"],
    ["fraction and range", "1/2", "1-2"],
  ])("keeps a different %s from reusing another request's answer", (_name, first, second) => {
    const request = (value: string) => `Please calculate the forecast for the next financial year using a value of ${value} in the report.`;
    expect(sameRequest(request(first), request(second))).toBe(false);
    expect(sameRequest(request(first), request(first).toUpperCase())).toBe(true);
  });
});

describe("whether two texts have the same words", () => {
  const MARKS: Array<[string, string, string]> = [["Thai", "ให้ไปหาป้าไหม", "ให้ไปหาป่าไหม"], ["Hindi", "करना", "करनी"]];

  it.each(MARKS)("TEST-13: %s requests that differ only in a combining mark are two requests", (_script, first, second) => {
    const request = (word: string) => `Please add this line to the shared notes for the next meeting: ${word}`;
    expect(sameRequest(request(first), request(second))).toBe(false);
    expect(sameRequest(request(first), request(first))).toBe(true);
  });

  it.each(MARKS)("TEST-13: short %s texts that differ only in a combining mark differ", (_script, first, second) => {
    expect(sameWords(first, second)).toBe(false);
    expect(sameWords(first, ` ${first}? `)).toBe(true);
  });

  it.each([
    ["a number", "3 left", "2 left"],
    ["a sign", "+5 degrees", "-5 degrees"],
    ["a mark next to a digit", "Deploy by 5?", "Deploy by 5"],
    ["a word", "Deploy it?", "Deploy them?"],
  ])("TEST-13: short texts that differ by %s differ", (_what, first, second) => {
    expect(sameWords(first, second)).toBe(false);
    expect(sameWords(first, first)).toBe(true);
  });

  it("TEST-13: case, spacing and ordinary punctuation do not count, and a text without words matches nothing", () => {
    expect(sameWords("CSV or Excel?", "csv,  or excel")).toBe(true);
    for (const [first, second] of [["", ""], ["?", "?"], ["...", " "]] as const) expect(sameWords(first, second)).toBe(false);
  });
});
