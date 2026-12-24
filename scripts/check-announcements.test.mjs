import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { describe, expect, it } from "vitest";

import { announcementProblems, lf, MAX_DAYS_AHEAD, MAX_FILE_BYTES, MAX_IMAGE_BYTES, promptsProblems, schemaText } from "./check-announcements.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const committed = read("announcements/announcements.json");
const example = JSON.parse(read("scripts/testing/fixtures/announcements.example.json"));
const NOW = Date.parse("2026-12-01T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const noPictures = () => null;
const problems = (value, options = {}) => announcementProblems(typeof value === "string" ? value : JSON.stringify(value, null, 2), { now: NOW, fileSize: noPictures, ...options });
const tip = (extra = {}) => ({ ...structuredClone(example.cards[0]), ...extra });
const withCards = (...cards) => ({ ...structuredClone(example), cards });

describe("the committed file", () => {
  it("is valid", () => {
    expect(announcementProblems(committed)).toEqual([]);
  });

  it("has its JSON Schema beside it, up to date with the app's own rules", () => {
    expect(lf(read("announcements/announcements.schema.json")), "run node scripts/check-announcements.mjs --write-schema").toBe(schemaText());
  });

  it("the JSON Schema an editor reads takes the committed file and the documented examples", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    // ajv-formats is CommonJS: the plugin is the module and its .default.
    (formats.default ?? formats)(ajv);
    const validate = ajv.compile(JSON.parse(schemaText()));
    expect(validate(JSON.parse(committed)), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(withCards(tip({ kind: "survey" })))).toBe(false);
  });

  it("the JSON Schema an editor reads refuses what the app refuses: a link that is not https, and a picture from outside the folder", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    (formats.default ?? formats)(ajv);
    const validate = ajv.compile(JSON.parse(schemaText()));
    const withImage = (url) => withCards({ ...structuredClone(example.cards[0]), image: { url, alt: { en: "A picture" } } });
    // A card that opens a plain http page, or a page with a user name in it: the app skips both.
    expect(validate(withCards(tip({ primary: { label: { en: "Go" }, action: { open_url: "http://example.com" } } }))), "an http link").toBe(false);
    expect(validate(withCards(tip({ primary: { label: { en: "Go" }, action: { open_url: "https://user:pass@example.com" } } }))), "a link with credentials").toBe(false);
    // The URL parser the app reads the link with lowercases the scheme, so an uppercase one is the same link.
    expect(validate(withCards(tip({ primary: { label: { en: "Go" }, action: { open_url: "HTTPS://example.com" } } }))), "an uppercase scheme").toBe(true);
    // A picture from somewhere other than this repository's announcements folder.
    expect(validate(withImage("https://example.com/picture.png")), "a picture from another host").toBe(false);
    expect(validate(withImage("https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/docs/kit.png")), "a picture from another folder").toBe(false);
    // A path the app refuses: an empty segment, or one that is `.` or `..`.
    const folder = "https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/announcements/";
    for (const path of ["a/_kit.png", "a/-kit.png", "a/.assets/kit.png", "a/.png"]) {
      expect(validate(withImage(folder + path)), path).toBe(true);
    }
    for (const path of ["a/../kit.png", "a/./kit.png", "a//kit.png"]) {
      expect(validate(withImage(folder + path)), `a picture at ${path}`).toBe(false);
    }
    // The one the app accepts.
    expect(validate(withImage(folder + "kit.png")), "a picture in the folder").toBe(true);
    expect(validate(withImage(folder + "a/kit.png")), "a picture in a subfolder").toBe(true);
  });
});

describe("what the check refuses", () => {
  it("the documented examples pass", () => {
    expect(problems(example)).toEqual([]);
  });

  it("malformed JSON, and a file too large for the corner", () => {
    expect(problems("{ not json")).toEqual(["the file is not valid JSON"]);
    expect(problems(" ".repeat(MAX_FILE_BYTES + 1))).toEqual([`the file is larger than ${MAX_FILE_BYTES} bytes`]);
  });

  it("a card the app could not show: an unknown kind or action, an http link, overflowing text, a typo'd field", () => {
    for (const card of [tip({ kind: "survey" }), tip({ primary: { label: "Go", action: { open: "billing" } } }), tip({ primary: { label: "Go", action: { open_url: "http://example.com" } } }),
      tip({ title: "x".repeat(61) }), tip({ titel: "Typo" }), tip({ ends: undefined })]) expect(problems(withCards(card)), JSON.stringify(card)).toHaveLength(1);
  });

  it("two cards with one id", () => {
    expect(problems(withCards(tip(), tip()))[0]).toMatch(/used twice/);
  });

  it("a sponsor's card with no label saying it is one", () => {
    const sponsor = { ...structuredClone(example.cards[1]) };
    delete sponsor.label;
    expect(problems(withCards(sponsor))).toEqual([`${sponsor.id}: a sponsor's card needs a label, such as "Sponsor", so people can tell it is one`]);
  });

  it("an end more than MAX_DAYS_AHEAD days away, though not an end already past", () => {
    expect(problems(withCards(tip({ ends: new Date(NOW + (MAX_DAYS_AHEAD + 1) * DAY).toISOString() })))[0]).toMatch(/days away/);
    expect(problems(withCards(tip({ ends: "2026-11-02T00:00:00Z" })))).toEqual([]);
  });

  it("a picture that is not in the repository, or too large", () => {
    const pictured = tip({ image: { url: "https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/announcements/images/tip.png", alt: "A tip" } });
    expect(problems(withCards(pictured))).toEqual(["tip-first-api-key: the picture announcements/images/tip.png is not in the repository"]);
    expect(problems(withCards(pictured), { fileSize: () => MAX_IMAGE_BYTES + 1 })[0]).toMatch(/larger than/);
    expect(problems(withCards(pictured), { fileSize: () => 40_000 })).toEqual([]);
  });

  it("ignores line endings: a CRLF checkout of an unchanged file is the same file", () => {
    const before = JSON.stringify(example, null, 2);
    expect(problems(before.replace(/\n/g, "\r\n"), { previous: before })).toEqual([]);
    expect(problems(before, { previous: before.replace(/\n/g, "\r\n") })).toEqual([]);
    expect(lf(schemaText().replace(/\n/g, "\r\n"))).toBe(schemaText());
  });

  it("a change that does not move updatedAt forward", () => {
    const before = JSON.stringify(example, null, 2);
    const edited = { ...structuredClone(example), cards: [tip({ title: "A new title" })] };
    expect(problems(edited, { previous: before })[0]).toMatch(/updatedAt did not move forward/);
    expect(problems({ ...edited, updatedAt: "2026-12-01T09:30:00Z" }, { previous: before })).toEqual([]);
    expect(problems(example, { previous: before }), "an unchanged file").toEqual([]);
  });
});

describe("the upgrade prompts' switch", () => {
  const flag = (off, updatedAt = "2026-12-09T00:00:00Z") => JSON.stringify({ updatedAt, off });

  it("the committed file is valid", () => {
    expect(promptsProblems(read("announcements/prompts.json"))).toEqual([]);
  });

  it("refuses a name no install knows, which would switch nothing off, and a shape an install would refuse", () => {
    expect(promptsProblems(flag(["upgrade-cards", "cloud-popup"]), { now: NOW + 10 * DAY })).toEqual([]);
    expect(promptsProblems(flag(["upgrade-card"]), { now: NOW + 10 * DAY })).toEqual(['announcements/prompts.json: off entry "upgrade-card" names no prompt']);
    expect(promptsProblems("{")).toEqual(["announcements/prompts.json is not valid JSON"]);
    expect(promptsProblems(JSON.stringify({ off: [] }))).toEqual(["announcements/prompts.json: updatedAt is not a date"]);
  });

  it("a change must move updatedAt forward, or installs keep the copy they have", () => {
    const before = flag([]);
    expect(promptsProblems(before, { previous: before, now: NOW + 10 * DAY })).toEqual([]);
    expect(promptsProblems(flag(["cloud-popup"]), { previous: before, now: NOW + 10 * DAY })).toEqual(["announcements/prompts.json changed but updatedAt did not move forward; installs keep the copy with the newest updatedAt"]);
    expect(promptsProblems(flag(["cloud-popup"], "2026-12-10T00:00:00Z"), { previous: before, now: NOW + 10 * DAY })).toEqual([]);
  });

  it("refuses an updatedAt in the future, which would hold every later edit back until then", () => {
    expect(promptsProblems(flag([], "2027-12-09T00:00:00Z"), { now: NOW })).toEqual(["announcements/prompts.json: updatedAt is in the future; installs would refuse every later edit until then"]);
    expect(promptsProblems(flag([], "2026-12-01T12:00:00Z"), { now: NOW }), "the day it is written").toEqual([]);
  });
});
