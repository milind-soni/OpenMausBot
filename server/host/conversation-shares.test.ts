import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { personKey } from "../person-key.ts";
import { CONVERSATION_SHARES_FILE, createConversationShares, shareKey } from "./conversation-shares.ts";
import { teamMemoryLine, TEAM_MEMORY_TEXT_MAX } from "./team-memory-saves.ts";

const rui = personKey({ id: "", email: "rui@acme.test" });
const marta = personKey({ id: "", email: "marta@acme.test" });
const ana = personKey({ id: "", email: "ana@acme.test" });
let dir = "";

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "team-share-shares-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("conversation shares", () => {
  it("gives a conversation shared with one person an audience of its own that names no person, read by those two", () => {
    const shares = createConversationShares({ dataDir: dir, team: true });
    shares.share("t1", rui, marta, 100);
    expect(shares.audienceOf("t1")).toBe(`member:${shareKey("t1")}`);
    expect(shareKey("t1")).not.toBe(rui);
    expect(shares.readers("t1")).toEqual([rui, marta]);
    expect(shares.isShareKey(shareKey("t1"))).toBe(true);
    expect(shares.isShareKey(rui)).toBe(false);
    expect(shares.audienceOf("t2"), "never shared").toBeNull();
    shares.share("t1", rui, "team", 200);
    expect(shares.audienceOf("t1")).toBe("team");
    expect(shares.readers("t1")).toBeNull();
    expect(createConversationShares({ dataDir: dir, team: true }).audienceOf("t1"), "kept across a restart").toBe("team");
  });

  it("remembers a conversation its person opened from a Slack channel, across a restart", () => {
    const shares = createConversationShares({ dataDir: dir, team: true });
    shares.share("t1", rui, "team", 100, "slack");
    shares.share("t2", rui, "team", 100);
    const again = createConversationShares({ dataDir: dir, team: true });
    expect([again.fromChat("t1"), again.fromChat("t2"), again.fromChat("t3")]).toEqual([true, false, false]);
    expect(again.audienceOf("t1")).toBe("team");
    expect(createConversationShares({ dataDir: dir, team: false }).fromChat("t1")).toBe(false);
  });

  it("keeps every share readable by a Cloud that only knows the Slack marker", () => {
    const shares = createConversationShares({ dataDir: dir, team: true });
    shares.share("pair", rui, marta, 100);
    shares.share("ordinary", rui, "team", 101);
    shares.share("slack", rui, "team", 102, "slack");
    shares.share("teams", rui, "team", 103, "msteams");
    const person = z.string().regex(/^p_[\w-]{22}$/);
    const previous = z.record(z.string().regex(/^[\w-]{1,128}$/), z.object({
      owner: person, with: z.union([z.literal("team"), person]), at: z.number(),
      before: z.object({ with: person, at: z.number() }).optional(), from: z.literal("slack").optional(),
    }));
    const raw = JSON.parse(readFileSync(join(dir, CONVERSATION_SHARES_FILE), "utf8"));
    expect(previous.parse(raw)).toEqual({
      pair: { owner: rui, with: marta, at: 100 }, ordinary: { owner: rui, with: "team", at: 101 },
      slack: { owner: rui, with: "team", at: 102, from: "slack" }, teams: { owner: rui, with: "team", at: 103, from: "slack" },
    });
    const again = createConversationShares({ dataDir: dir, team: true });
    expect(again.get("teams")?.app).toBe("msteams");
    expect(again.fromChat("teams")).toBe(true);
  });

  it("keeps the oldest share however many there are, also after a restart", () => {
    const many = Object.fromEntries(Array.from({ length: 50_000 }, (_, n) => [`t${n}`, { owner: rui, with: marta, at: n }]));
    writeFileSync(join(dir, CONVERSATION_SHARES_FILE), JSON.stringify(many));
    const shares = createConversationShares({ dataDir: dir, team: true });
    shares.share("newest", rui, ana);
    for (const kept of [shares, createConversationShares({ dataDir: dir, team: true })]) {
      expect(kept.readers("t0")).toEqual([rui, marta]);
      expect(kept.readers("newest")).toEqual([rui, ana]);
    }
  });

  it("is nothing off a team", () => {
    createConversationShares({ dataDir: dir, team: true }).share("t1", rui, marta);
    const off = createConversationShares({ dataDir: dir, team: false });
    expect(off.audienceOf("t1")).toBeNull();
    expect(off.readers("t1")).toBeNull();
  });

  it("keeps what was said before a share with its owner, and what was said while shared with one person with those two", () => {
    const shares = createConversationShares({ dataDir: dir, team: true });
    shares.share("t1", rui, marta, 100);
    expect(shares.reaches({ threadId: "t1", at: 50 }, marta)).toBe(false);
    expect(shares.reaches({ threadId: "t1", at: 50 }, rui)).toBe(true);
    expect(shares.reaches({ threadId: "t1", at: 150 }, marta)).toBe(true);
    shares.share("t1", rui, "team", 200);
    expect(shares.reaches({ threadId: "t1", at: 150 }, marta)).toBe(true);
    expect(shares.reaches({ threadId: "t1", at: 150 }, ana)).toBe(false);
    expect(shares.reaches({ threadId: "t1", at: 50 }, marta)).toBe(false);
    expect(shares.reaches({ threadId: "t1", at: 250 }, ana)).toBe(true);
  });

  it("dissolves a share with one person when either leaves, into the other's own; the team's stays", () => {
    const shares = createConversationShares({ dataDir: dir, team: true });
    shares.share("handed", rui, marta);
    shares.share("received", ana, rui);
    shares.share("team", rui, "team");
    const ending = shares.endingWith(rui);
    expect(ending).toEqual([{ threadId: "handed", to: marta }, { threadId: "received", to: ana }]);
    expect(shares.readers("handed"), "listing them ends none").toEqual([rui, marta]);
    shares.forget(ending.map(({ threadId }) => threadId));
    expect(shares.audienceOf("handed")).toBeNull();
    expect(shares.audienceOf("team")).toBe("team");
  });

  it("marks each person's copy: shared, and who the other reader is", () => {
    const shares = createConversationShares({ dataDir: dir, team: true });
    shares.share("t1", rui, marta);
    const names = (key: string) => (key === rui ? "Rui" : "Marta");
    expect(shares.forViewer({ threadId: "t1" }, rui, names)).toEqual({ threadId: "t1", shared: true, sharedWith: { name: "Marta", byYou: true } });
    expect(shares.forViewer({ threadId: "t1" }, marta, names)).toEqual({ threadId: "t1", shared: true, sharedWith: { name: "Rui" } });
    expect(shares.forViewer({ threadId: "t9" }, rui, names)).toEqual({ threadId: "t9" });
  });
});

describe("a team memory line", () => {
  it("says who saved it and when", () => {
    expect(teamMemoryLine("  We ship\non 3 March ", "Rui", Date.UTC(2026, 10, 11))).toBe("We ship on 3 March (saved by Rui, 2026-11-11)");
  });

  it("keeps one note's worth of a long message, cut at a word, and says it was shortened", () => {
    const line = teamMemoryLine(Array.from({ length: 400 }, () => "word").join(" "), "Rui", Date.UTC(2026, 10, 11));
    expect(line).toMatch(/^word( word)*… \(shortened; saved by Rui, 2026-11-11\)$/);
    expect(line.length).toBeLessThanOrEqual(TEAM_MEMORY_TEXT_MAX + 50);
  });

  it("keeps the last word when the cut lands exactly at its end, however long that word is", () => {
    const long = "b".repeat(TEAM_MEMORY_TEXT_MAX - 2);
    expect(teamMemoryLine(`a ${long} c`, "Rui", Date.UTC(2026, 10, 11))).toBe(`a ${long}… (shortened; saved by Rui, 2026-11-11)`);
    const exact = `${"w".repeat(TEAM_MEMORY_TEXT_MAX - 5)} word`;
    expect(teamMemoryLine(`${exact} more`, "Rui", Date.UTC(2026, 10, 11))).toBe(`${exact}… (shortened; saved by Rui, 2026-11-11)`);
  });

  it("still drops a word the cut falls inside, and trims a cut that lands on the space", () => {
    expect(teamMemoryLine(`hello ${"x".repeat(TEAM_MEMORY_TEXT_MAX)}`, "Rui", Date.UTC(2026, 10, 11)))
      .toBe("hello… (shortened; saved by Rui, 2026-11-11)");
    const head = "a".repeat(TEAM_MEMORY_TEXT_MAX - 1);
    expect(teamMemoryLine(`${head} bbbb`, "Rui", Date.UTC(2026, 10, 11))).toBe(`${head}… (shortened; saved by Rui, 2026-11-11)`);
  });

  it("does not leave half a character when the cut falls inside one", () => {
    const head = "x".repeat(TEAM_MEMORY_TEXT_MAX - 1);
    expect(teamMemoryLine(`${head}😀 more`, "Rui", Date.UTC(2026, 10, 11)))
      .toBe(`${head}… (shortened; saved by Rui, 2026-11-11)`);
    expect(teamMemoryLine(`hello ${"x".repeat(TEAM_MEMORY_TEXT_MAX - 7)}😀tail`, "Rui", Date.UTC(2026, 10, 11)))
      .toBe("hello… (shortened; saved by Rui, 2026-11-11)");
    const whole = `${"x".repeat(TEAM_MEMORY_TEXT_MAX - 2)}😀`;
    expect(teamMemoryLine(`${whole} more`, "Rui", Date.UTC(2026, 10, 11)))
      .toBe(`${whole}… (shortened; saved by Rui, 2026-11-11)`);
  });
});
