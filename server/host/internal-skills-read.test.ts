import { describe, expect, it } from "vitest";

import type { SkillListing } from "../skills.ts";
import type { BotRecord } from "../store.ts";
import { createInternalSkillsRead } from "./internal-skills-read.ts";

const listing = (name: string): SkillListing => ({
  name,
  description: "",
  enabled: true,
  editable: true,
  source: "own",
  sha256: "a".repeat(64),
  importedAt: "2026-01-01T00:00:00.000Z",
  warnings: [],
  skippedFiles: [],
});

const bot = (id: string, extra: Record<string, unknown> = {}): BotRecord =>
  ({ id, name: id, threadId: `thread-${id}`, ...extra }) as unknown as BotRecord;

function setup(bots: BotRecord[]) {
  const asked: Array<{ botId: string; threadId: string; includeVm: boolean }> = [];
  const read = createInternalSkillsRead({
    bot: (id) => bots.find((candidate) => candidate.id === id) ?? null,
    connectorThread: (botId, threadId) => bots.some((candidate) => candidate.id === botId && candidate.threadId === threadId),
    listBotSkills: (target, threadId, includeVm) => {
      asked.push({ botId: target.id, threadId, includeVm });
      return [listing(`${target.id}-skill`)];
    },
    harnessListing: (botId, skills) => skills.map((skill) => ({ ...skill, harness: botId })),
    stagedSkillListing: (staged) => staged,
  });
  return { read, asked };
}

describe("reading skills for an internal turn", () => {
  it("lists the sender's own skills through the harness and includes its staged writes", () => {
    const from = bot("chief", { chiefOfStaff: true });
    const { read, asked } = setup([from]);
    const answer = read(from, from.threadId, null);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ skills: [{ name: "chief-skill", harness: "chief" }] });
    expect(answer.body).toHaveProperty("staged");
    expect(answer.body).not.toHaveProperty("bot");
    expect(asked).toEqual([{ botId: "chief", threadId: "thread-chief", includeVm: false }]);
  });

  it("lets a Chief read a bot in a department it is in charge of, without that bot's staged writes", () => {
    const from = bot("chief", { chiefOfStaff: true, section: "Ops", managedSections: ["Sales"] });
    const target = bot("sales-bot", { section: "Sales" });
    const { read, asked } = setup([from, target]);
    const answer = read(from, from.threadId, target.id);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      bot: { id: "sales-bot", name: "sales-bot" },
      skills: [{ name: "sales-bot-skill" }],
    });
    expect(answer.body).not.toHaveProperty("staged");
    expect(asked).toEqual([{ botId: "sales-bot", threadId: "thread-sales-bot", includeVm: false }]);
  });

  it("refuses a bot in a department the Chief does not manage", () => {
    const from = bot("chief", { chiefOfStaff: true, section: "Ops" });
    const target = bot("sales-bot", { section: "Sales" });
    const { read } = setup([from, target]);
    const answer = read(from, from.threadId, target.id);
    expect(answer.status).toBe(403);
    expect(answer.body).toMatchObject({ error: expect.stringContaining("Sales department") });
  });

  it("refuses a sender that is not a Chief, and a hidden or missing target", () => {
    const from = bot("worker", { section: "Ops" });
    const hidden = bot("hidden-bot", { hidden: true });
    const chief = bot("chief", { chiefOfStaff: true, section: "Ops" });
    const { read } = setup([from, hidden, chief]);
    expect(read(from, from.threadId, hidden.id).status).toBe(404);
    expect(read(from, from.threadId, "missing").status).toBe(404);
    expect(read(from, from.threadId, chief.id).body).toMatchObject({ error: expect.stringContaining("only a Chief of Staff") });
  });

  it("does not read a bot shared with different people through the Chief's department authority", () => {
    const from = bot("chief", { chiefOfStaff: true, section: "Ops" });
    const restricted = bot("ada-bot", { section: "Ops", visibility: { people: ["ada@example.com"] } });
    const { read } = setup([from, restricted]);
    expect(read(from, from.threadId, restricted.id)).toEqual({
      status: 404,
      body: { error: "no bot with that id — call list_bots and copy the exact id from the result" },
    });
  });

  it("does not list this place's skills under a linked bot that lives elsewhere", () => {
    const from = bot("chief", { chiefOfStaff: true });
    const linked = bot("link-cloud-writer", {
      home: { place: "cloud", placeName: "My Cloud", botId: "writer" },
      threadId: "",
    });
    const { read, asked } = setup([from, linked]);
    expect(read(from, from.threadId, linked.id).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("refuses when the sender's conversation does not belong to it", () => {
    const from = bot("chief", { chiefOfStaff: true });
    const { read } = setup([from]);
    const answer = read(from, "thread-someone-else", null);
    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({ error: "source conversation does not belong to sender" });
  });
});
