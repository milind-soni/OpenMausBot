// A person's own profile on disk (people/<person>/profile.json), and the one thing the attachment cleanup asks of it:
// every picture a person chose here, so a Settings Clear never takes a member's own photo.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ABOUT_ME_MAX, createPeopleAbout, normalizeAboutMe } from "./people-about.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const JO = "p_jo00000000000000000000";
const RAY = "p_ray0000000000000000000";
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

function people() {
  const dir = mkdtempSync(join(tmpdir(), "omb-people-about-")); dirs.push(dir);
  return { people: createPeopleAbout(dir), dir };
}

describe("every picture the people here chose", () => {
  it("lists one per person who has one, and none before anybody has a profile at all", () => {
    const { people: store } = people();
    expect(store.avatarUrls()).toEqual([]);
    store.saveProfile(JO, { avatarUrl: "/api/attachments/jo.png" });
    store.saveProfile(RAY, {});
    expect(store.avatarUrls(), "a person who chose none is not in the list").toEqual(["/api/attachments/jo.png"]);
    store.saveProfile(RAY, { avatarUrl: "/api/attachments/ray.png" });
    expect([...store.avatarUrls()].sort()).toEqual(["/api/attachments/jo.png", "/api/attachments/ray.png"]);
  });

  it("leaves out an unreadable profile and a folder that is nobody's key, rather than failing the whole listing", () => {
    const { people: store, dir } = people();
    store.saveProfile(JO, { avatarUrl: "/api/attachments/jo.png" });
    writeFileSync(join(dir, "people", RAY.replace("p_", "")), "not a person folder");
    store.saveProfile(RAY, { avatarUrl: "/api/attachments/ray.png" });
    writeFileSync(join(dir, "people", RAY, "profile.json"), "{ broken");
    expect(store.avatarUrls()).toEqual(["/api/attachments/jo.png"]);
  });
});

describe("an About me as it is kept", () => {
  it("is what the writer stores, so a length checked with it is the length that reaches disk", () => {
    const { people: store } = people();
    expect(normalizeAboutMe("  a line\r\nand another  ")).toBe("a line\nand another");
    const full = `\r\n${"x".repeat(ABOUT_ME_MAX)}\r\n`;
    expect(normalizeAboutMe(full).length, "the surrounding space is not part of the limit").toBe(ABOUT_ME_MAX);
    expect(store.write(JO, full)).toBe(normalizeAboutMe(full));
    expect(store.read(JO)).toBe(normalizeAboutMe(full));
  });
});
