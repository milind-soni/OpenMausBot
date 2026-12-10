import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { SkillRequestCardData } from "../../shared/skill-request.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import { DATA_DIR } from "../config.ts";
import { flushDecisionLog } from "../decision-log.ts";
import { UNDO_STALE } from "../direct-apply.ts";
import { ensureSections } from "../section-context.ts";
import {
  installLibrarySkill,
  libraryGrantFor,
  librarySkillFilePath,
  librarySkillOptOuts,
  readSkillLibraryIndex,
  retireLibrarySkill,
  setLibrarySkillDepartments,
  setLibrarySkillEveryBot,
  setLibrarySkillOptOut,
  skillsLibraryRoot,
  updateLibrarySkill,
} from "../skill-library.ts";
import type { SwitchableSkill } from "../skill-switch.ts";
import { installSkill, listSkills, readSkillFile, setSkillEnabled } from "../skills.ts";
import type { BotRecord } from "../store.ts";
import { createTeammateSkillsHost } from "./teammate-skills-host.ts";

afterAll(async () => {
  await flushDecisionLog(DATA_DIR);
});

let seq = 0;
const uid = (prefix: string) => `${prefix}-${++seq}`;
const skillMd = (name: string, body = "Follow the team checklist.") =>
  `---\nname: ${name}\ndescription: Runs ${name} safely.\n---\n\n# ${name}\n\n${body}\n`;

function createFixture(options: {
  libraryEnabled?: boolean;
  mode?: "apply" | "ask" | "off";
  room?: boolean;
  throwPatchForName?: string;
  onPatch?: (bot: BotRecord, patch: Partial<BotRecord>) => void;
  throwAppend?: () => boolean;
  throwAfterAppend?: () => boolean;
  throwPatchMessage?: () => boolean;
  failTurn?: string;
  extraBots?: BotRecord[];
} = {}) {
  const chief = { id: uid("chief"), name: "Chief", color: "blue", chiefOfStaff: true } as BotRecord;
  const ada = { id: uid("ada"), name: "Ada", color: "red", section: "Ops" } as BotRecord;
  const bea = { id: uid("bea"), name: "Bea", color: "green", section: "Ops" } as BotRecord;
  const list: BotRecord[] = [chief, ada, bea, ...(options.extraBots ?? [])];
  const bots = new Map<string, BotRecord>(list.map((bot) => [bot.id, bot]));
  const ownSkills = new Map<string, { kind: SwitchableSkill["kind"]; enabled: boolean; text: string }>();
  const messages: Array<{ id: string; card: OptionCardData }> = [];

  const host = createTeammateSkillsHost({
    store: {
      get bots() { return [...bots.values()]; },
      bot: (id: string) => bots.get(id) ?? null,
      patchBot: (id: string, patch: Partial<BotRecord>) => {
        const existing = bots.get(id);
        if (!existing) return null;
        // Mirror real Store.patchBot: mutate the live record in memory before disk persistence can throw.
        Object.assign(existing, patch);
        options.onPatch?.(existing, patch);
        if (options.throwPatchForName && existing.name === options.throwPatchForName) {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
        return existing;
      },
      groupByThread: () => (options.room ? ({} as never) : undefined),
      messagesFor: (() => messages) as never,
      appendMessage: ((_threadId: string, msg: { card: OptionCardData }) => {
        if (options.throwAppend?.()) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        messages.push({ id: `m${messages.length}`, card: msg.card });
        if (options.throwAfterAppend?.()) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }) as never,
      patchMessage: ((_threadId: string, id: string, patch: { card: OptionCardData }) => {
        if (options.throwPatchMessage?.()) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        messages.find((msg) => msg.id === id)!.card = patch.card;
      }) as never,
    },
    dataDir: DATA_DIR,
    persistence: () => ({ ok: true }),
    refusal: () => null,
    skill: (bot, name) => {
      const diskOwn = listSkills(bot.id).find((skill) => skill.name === name);
      if (diskOwn) {
        return { kind: diskOwn.source.startsWith("org:") ? "fixed" : "own", enabled: diskOwn.enabled, text: readSkillFile(bot.id, name), source: diskOwn.source, description: diskOwn.description };
      }
      const own = ownSkills.get(`${bot.id}/${name}`);
      if (own) return { kind: own.kind, enabled: own.enabled, text: own.text, source: "conversation", description: name };
      const entry = readSkillLibraryIndex(skillsLibraryRoot(DATA_DIR))[name];
      if (!entry) return undefined;
      const grant = libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir: DATA_DIR })(entry);
      return grant ? { kind: "fixed", enabled: entry.reviewState === "approved", text: null, source: entry.source, description: entry.description } : undefined;
    },
    turn: (botId, name, on) => {
      if (options.failTurn === `${botId}/${name}`) return { error: "disk full" };
      if (listSkills(botId).some((skill) => skill.name === name)) return setSkillEnabled(botId, name, on);
      ownSkills.get(`${botId}/${name}`)!.enabled = on;
      return { name, enabled: on };
    },
    noteSkillChange: () => {},
    mode: () => options.mode ?? "apply",
    libraryEnabled: () => options.libraryEnabled ?? true,
  });

  const grantOf = (bot: BotRecord, name: string) => {
    const entry = readSkillLibraryIndex(skillsLibraryRoot(DATA_DIR))[name];
    return entry ? libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir: DATA_DIR })(entry) : null;
  };
  const card = () => messages.at(-1)!.card;
  const request = () => card().skillRequest as SkillRequestCardData;
  const approve = (behavior: "allow" | "deny" = "allow") =>
    host.resolve({ botId: chief.id, threadId: "t1", requestId: request().requestId, behavior, reviewedSha256: request().sha256 }, messages.at(-1)!.id, card(), request());
  const undo = () => host.undo(chief.id, "t1", { id: messages.at(-1)!.id, card: card() } as never, request());

  return { chief, ada, bea, bots, host, ownSkills, messages, grantOf, card, request, approve, undo };
}

function seedLib(prefix: string, options: { approved?: boolean; everyBot?: boolean; source?: string; files?: Array<{ path: string; content: string }> } = {}) {
  const name = uid(prefix);
  const installed = installLibrarySkill({
    name,
    instructions: skillMd(name),
    source: options.source ?? "local-import",
    reviewState: options.approved === false ? "disabled" : "approved",
    ...(options.files ? { files: options.files } : {}),
  });
  expect(installed).not.toHaveProperty("error");
  if (options.everyBot) expect(setLibrarySkillEveryBot(name, true)).not.toHaveProperty("error");
  return name;
}

describe("Chief teammate switching for Skills Library entries", () => {
  it("assigns and unassigns an approved library skill via assignedSkills, and Undo reverts cleanly", () => {
    const f = createFixture();
    const skill = seedLib("lib-assign");

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: skill, on: true }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied", changes: 1 } });
    expect(f.ada.assignedSkills).toEqual([skill]);
    expect(f.grantOf(f.ada, skill)).toBe("assigned");
    expect(f.grantOf(f.bea, skill)).toBeNull();
    expect(librarySkillOptOuts(f.ada.id, DATA_DIR).has(skill)).toBe(false);

    expect(f.undo()).toEqual({ claimed: true, state: "undone" });
    expect(f.ada.assignedSkills).toEqual([]);
    expect(f.grantOf(f.ada, skill)).toBeNull();
    expect(librarySkillOptOuts(f.ada.id, DATA_DIR).has(skill)).toBe(false);

    f.ada.assignedSkills = [skill];
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: skill, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied", changes: 1 } });
    expect(f.ada.assignedSkills).toEqual([]);
    expect(librarySkillOptOuts(f.ada.id, DATA_DIR).has(skill)).toBe(false);

    expect(f.undo()).toEqual({ claimed: true, state: "undone" });
    expect(f.ada.assignedSkills).toEqual([skill]);
  });

  it("opts a teammate out of an everyBot skill without altering global everyBot, and restores cleanly", () => {
    const f = createFixture();
    const skill = seedLib("lib-every", { everyBot: true });

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: skill, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied", changes: 1 } });
    expect(f.grantOf(f.bea, skill)).toBeNull();
    expect(f.grantOf(f.ada, skill)).toBe("everyBot");
    expect(readSkillLibraryIndex(skillsLibraryRoot(DATA_DIR))[skill]!.everyBot).toBe(true);
    expect(librarySkillOptOuts(f.bea.id, DATA_DIR).has(skill)).toBe(true);

    expect(f.undo()).toEqual({ claimed: true, state: "undone" });
    expect(f.grantOf(f.bea, skill)).toBe("everyBot");
    expect(librarySkillOptOuts(f.bea.id, DATA_DIR).has(skill)).toBe(false);

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: skill, on: false }] }, "full-access").status).toBe(201);
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: skill, on: true }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied", changes: 1 } });
    expect(f.grantOf(f.bea, skill)).toBe("everyBot");
    expect(f.bea.assignedSkills).toBeUndefined();
    expect(librarySkillOptOuts(f.bea.id, DATA_DIR).has(skill)).toBe(false);
    expect(f.undo()).toEqual({ claimed: true, state: "undone" });
    expect(librarySkillOptOuts(f.bea.id, DATA_DIR).has(skill)).toBe(true);
  });

  it("opts a teammate out of a department-granted library skill without touching department-skills.json", () => {
    const dept = uid("dept");
    ensureSections([dept]);
    const f = createFixture();
    f.ada.section = dept;
    f.bea.section = dept;
    const skill = seedLib("lib-dept");
    expect(setLibrarySkillDepartments(skill, [dept])).toEqual({ departments: [dept] });

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: skill, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    expect(f.grantOf(f.bea, skill)).toBeNull();
    expect(f.grantOf(f.ada, skill)).toBe("department");

    expect(f.undo()).toEqual({ claimed: true, state: "undone" });
    expect(f.grantOf(f.bea, skill)).toBe("department");
  });

  it("accumulates multi-skill batches, rolls back atomically on throw, and rolls back partial Undo failure", () => {
    const f1 = createFixture();
    const s1 = seedLib("lib-multi-a");
    const s2 = seedLib("lib-multi-b");
    const s3 = seedLib("lib-multi-every", { everyBot: true });
    f1.ownSkills.set(`${f1.bea.id}/own-lint`, { kind: "own", enabled: true, text: skillMd("own-lint") });

    expect(f1.host.stage(f1.chief, "t1", { changes: [
      { bot_id: f1.ada.id, skill_name: s1, on: true },
      { bot_id: f1.ada.id, skill_name: s2, on: true },
      { bot_id: f1.bea.id, skill_name: s3, on: false },
      { bot_id: f1.bea.id, skill_name: "own-lint", on: false },
    ] }, "full-access")).toMatchObject({ status: 201, body: { state: "applied", changes: 4 } });
    expect(f1.ada.assignedSkills).toEqual([s1, s2].sort());
    expect(f1.grantOf(f1.bea, s3)).toBeNull();
    expect(f1.ownSkills.get(`${f1.bea.id}/own-lint`)!.enabled).toBe(false);

    expect(f1.undo()).toEqual({ claimed: true, state: "undone" });
    expect(f1.ada.assignedSkills).toEqual([]);
    expect(f1.grantOf(f1.bea, s3)).toBe("everyBot");
    expect(f1.ownSkills.get(`${f1.bea.id}/own-lint`)!.enabled).toBe(true);

    const f2 = createFixture({ throwPatchForName: "Bea" });
    const failed = f2.host.stage(f2.chief, "t1", { changes: [
      { bot_id: f2.ada.id, skill_name: s1, on: true },
      { bot_id: f2.ada.id, skill_name: s3, on: false },
      { bot_id: f2.bea.id, skill_name: s2, on: true },
    ] }, "full-access");
    expect(failed).toMatchObject({ status: 422, body: { state: "failed" } });
    expect(failed.body.error).toContain("Nothing was changed");
    expect(f2.ada.assignedSkills).toEqual([]);
    expect(f2.bea.assignedSkills).toBeUndefined();
    expect(Object.hasOwn(f2.bea, "assignedSkills")).toBe(false);
    expect(f2.grantOf(f2.ada, s3)).toBe("everyBot");
    expect(librarySkillOptOuts(f2.ada.id, DATA_DIR).has(s3)).toBe(false);

    const keep = seedLib("lib-keep");
    f2.bea.assignedSkills = [keep];
    expect(f2.host.stage(f2.chief, "t1", { changes: [{ bot_id: f2.bea.id, skill_name: s2, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { state: "failed", error: expect.stringContaining("Nothing was changed") } });
    expect(f2.bea.assignedSkills).toEqual([keep]);

    let failUndoOwn = false;
    const f3 = createFixture();
    f3.ownSkills.set(`${f3.bea.id}/own-fail`, { kind: "own", enabled: true, text: skillMd("own-fail") });
    const f3Host = createTeammateSkillsHost({
      store: {
        get bots() { return [f3.chief, f3.ada, f3.bea]; },
        bot: (id: string) => [f3.chief, f3.ada, f3.bea].find((b) => b.id === id) ?? null,
        patchBot: (id: string, patch: Partial<BotRecord>) => {
          const b = [f3.chief, f3.ada, f3.bea].find((one) => one.id === id);
          return b ? Object.assign(b, patch) : null;
        },
        groupByThread: () => undefined,
        appendMessage: ((_t: string, msg: { card: OptionCardData }) => { f3.messages.push({ id: `u${f3.messages.length}`, card: msg.card }); }) as never,
        patchMessage: (() => {}) as never,
      },
      dataDir: DATA_DIR,
      persistence: () => ({ ok: true }),
      refusal: () => null,
      skill: (bot, name) => f3.ownSkills.has(`${bot.id}/${name}`) ? { kind: "own", enabled: f3.ownSkills.get(`${bot.id}/${name}`)!.enabled, text: skillMd(name), source: "conversation", description: name } : undefined,
      turn: (botId, name, on) => {
        if (failUndoOwn && botId === f3.bea.id && name === "own-fail") return { error: "undo write failed" };
        f3.ownSkills.get(`${botId}/${name}`)!.enabled = on;
        return { name, enabled: on };
      },
      noteSkillChange: () => {},
      libraryEnabled: () => true,
    });
    expect(f3Host.stage(f3.chief, "t1", { changes: [
      { bot_id: f3.ada.id, skill_name: s1, on: true },
      { bot_id: f3.bea.id, skill_name: "own-fail", on: false },
    ] }, "full-access")).toMatchObject({ status: 201, body: { state: "applied" } });
    failUndoOwn = true;
    const lastMsg = f3.messages.at(-1)!;
    const undoErr = f3Host.undo(f3.chief.id, "t1", { id: lastMsg.id, card: lastMsg.card } as never, lastMsg.card.skillRequest as SkillRequestCardData);
    expect(undoErr).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect("error" in undoErr && undoErr.error).toContain("Nothing was changed");
    expect(f3.ada.assignedSkills).toEqual([s1]);
  });

  it("refuses unapproved or tampered library skills, and checks card approval and Undo staleness", () => {
    const f = createFixture({ mode: "ask" });
    const unapproved = seedLib("lib-disabled", { approved: false });
    const tampered = seedLib("lib-tamper");
    const withFiles = seedLib("lib-files", { files: [{ path: "references/guide.md", content: "v1" }] });
    const valid = seedLib("lib-valid");

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: unapproved, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("disabled in the skills library") } });
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: unapproved, on: false }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("already off") } });

    writeFileSync(librarySkillFilePath(tampered, skillsLibraryRoot(DATA_DIR)), skillMd(tampered, "Injected."));
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: tampered, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("changed outside OpenMausBot") } });

    writeFileSync(join(skillsLibraryRoot(DATA_DIR), "skills", withFiles, "references/guide.md"), "tampered");
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: withFiles, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("changed outside OpenMausBot") } });

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: valid, on: true }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "pending" } });
    expect(f.ada.assignedSkills).toBeUndefined();

    const idx = readSkillLibraryIndex(skillsLibraryRoot(DATA_DIR))[valid]!;
    expect(updateLibrarySkill({ name: valid, instructions: skillMd(valid, "Updated body."), expectSha256: idx.sha256 })).not.toHaveProperty("error");
    expect(f.approve()).toMatchObject({ claimed: true, status: 422, error: expect.stringContaining("changed after this card was shown") });
    expect(f.ada.assignedSkills).toBeUndefined();

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: valid, on: true }] }, "full-access")).toMatchObject({ status: 201, body: { state: "pending" } });
    expect(f.approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(f.ada.assignedSkills).toEqual([valid]);

    f.ada.assignedSkills = [];
    expect(f.undo()).toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE });

    const valid2 = seedLib("lib-retire");
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: valid2, on: true }] }, "full-access")).toMatchObject({ status: 201 });
    expect(f.approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    const entry2 = readSkillLibraryIndex(skillsLibraryRoot(DATA_DIR))[valid2]!;
    expect(retireLibrarySkill(valid2, entry2.sha256)).toEqual({ retired: true });
    expect(f.undo()).toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true });
  });

  it("keeps private, org, native/project skills, and libraryEnabled=false under existing rules", () => {
    const f = createFixture();
    const shadowed = seedLib("lib-shadow");
    expect(installSkill(f.ada.id, "conversation:chat", [{ path: "SKILL.md", content: skillMd(shadowed, "Private copy.") }])).not.toHaveProperty("error");
    expect(setSkillEnabled(f.ada.id, shadowed, true)).not.toHaveProperty("error");

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: shadowed, on: false }] }, "full-access")).toMatchObject({ status: 201 });
    expect(listSkills(f.ada.id).find((skill) => skill.name === shadowed)?.enabled).toBe(false);
    expect(librarySkillOptOuts(f.ada.id, DATA_DIR).has(shadowed)).toBe(false);

    const orgNamed = seedLib("lib-org");
    expect(installSkill(f.ada.id, "org:acme", [{ path: "SKILL.md", content: skillMd(orgNamed, "Org copy.") }])).not.toHaveProperty("error");
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: orgNamed, on: false }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("only the person can change it") } });

    const nativeNamed = seedLib("lib-native");
    f.ownSkills.set(`${f.ada.id}/${nativeNamed}`, { kind: "fixed", enabled: true, text: skillMd(nativeNamed, "Native.") });
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: nativeNamed, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("only the person can change it") } });

    const offFixture = createFixture({ libraryEnabled: false });
    const libOff = seedLib("lib-disabled-flag");
    expect(offFixture.host.stage(offFixture.chief, "t1", { changes: [{ bot_id: offFixture.ada.id, skill_name: libOff, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${libOff}"`) } });
  });

  it("enforces learned-skill audience boundaries and narrower-visibility card gating", () => {
    const aliceHolder = { id: uid("holder"), name: "Holder", color: "purple", visibility: { people: ["alice@example.test"] }, assignedSkills: [] as string[] } as BotRecord;
    const aliceChief = { id: uid("alice-chief"), name: "AliceChief", color: "blue", chiefOfStaff: true, visibility: { people: ["alice@example.test"] } } as BotRecord;
    const aliceTarget = { id: uid("alice-target"), name: "AliceTarget", color: "green", visibility: { people: ["alice@example.test"] } } as BotRecord;
    const f = createFixture({ extraBots: [aliceHolder, aliceChief, aliceTarget] });

    const learnedNarrow = seedLib("learned-narrow", { source: "learn:private" });
    aliceHolder.assignedSkills = [learnedNarrow];

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: learnedNarrow, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${learnedNarrow}"`) } });
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: aliceTarget.id, skill_name: learnedNarrow, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${learnedNarrow}"`) } });

    expect(f.host.stage(aliceChief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: learnedNarrow, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("narrower audience") } });

    expect(f.host.stage(aliceChief, "t1", { changes: [{ bot_id: aliceTarget.id, skill_name: learnedNarrow, on: true }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    expect(aliceTarget.assignedSkills).toEqual([learnedNarrow]);

    const adminApproved = seedLib("admin-approved", { source: "local-import" });
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: aliceTarget.id, skill_name: adminApproved, on: true }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "pending" } });
    expect(aliceTarget.assignedSkills).toEqual([learnedNarrow]);
    expect(f.approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(aliceTarget.assignedSkills).toEqual([adminApproved, learnedNarrow].sort());
  });

  it("excludes defaultBot, hidden, and stand-in learned holders and re-checks audience on Undo", () => {
    const personalBot = {
      id: uid("personal"), name: "AliceMaus", color: "pink",
      defaultBot: { person: "alice@example.test" }, visibility: { people: ["alice@example.test"] }, assignedSkills: [] as string[],
    } as BotRecord;
    const personalOpen = {
      id: uid("personal-open"), name: "BobMaus", color: "pink",
      defaultBot: { person: "bob@example.test" }, assignedSkills: [] as string[],
    } as BotRecord;
    const archivedHolder = { id: uid("archived"), name: "Archived", color: "blue", hidden: true, assignedSkills: [] as string[] } as unknown as BotRecord;
    const standInHolder = { id: uid("standin"), name: "RemoteHolder", color: "green", home: { placeId: "p1", placeName: "Mac" }, assignedSkills: [] as string[] } as unknown as BotRecord;
    const adminChief = { id: uid("admin-chief"), name: "AdminChief", color: "blue", chiefOfStaff: true, visibility: "admins" } as BotRecord;
    const adminTarget = { id: uid("admin-target"), name: "AdminTarget", color: "green", visibility: "admins" } as BotRecord;
    const aliceChief = { id: uid("alice-chief"), name: "AliceChief", color: "blue", chiefOfStaff: true, visibility: { people: ["alice@example.test"] } } as BotRecord;
    const aliceTarget = { id: uid("alice-target"), name: "AliceTarget", color: "green", visibility: { people: ["alice@example.test"] }, assignedSkills: [] as string[] } as BotRecord;
    const aliceBackup = { id: uid("alice-backup"), name: "AliceBackup", color: "green", visibility: { people: ["alice@example.test"] }, assignedSkills: [] as string[] } as BotRecord;

    const f = createFixture({ extraBots: [personalBot, personalOpen, archivedHolder, standInHolder, adminChief, adminTarget, aliceChief, aliceTarget, aliceBackup] });

    const sPersonal = seedLib("learned-personal", { source: "learn:private" });
    personalBot.assignedSkills = [sPersonal];
    expect(f.host.stage(adminChief, "t1", { changes: [{ bot_id: adminTarget.id, skill_name: sPersonal, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${sPersonal}"`) } });

    const sPersonalOpen = seedLib("learned-personal-open", { source: "learn:private" });
    personalOpen.assignedSkills = [sPersonalOpen];
    expect(f.host.stage(adminChief, "t1", { changes: [{ bot_id: adminTarget.id, skill_name: sPersonalOpen, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${sPersonalOpen}"`) } });
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: sPersonalOpen, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${sPersonalOpen}"`) } });

    const sArchived = seedLib("learned-archived", { source: "learn:private" });
    archivedHolder.assignedSkills = [sArchived];
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: sArchived, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${sArchived}"`) } });

    const sStandIn = seedLib("learned-standin", { source: "learn:private" });
    standInHolder.assignedSkills = [sStandIn];
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.ada.id, skill_name: sStandIn, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${sStandIn}"`) } });

    const sSole = seedLib("learned-sole-undo", { source: "learn:private" });
    aliceTarget.assignedSkills = [sSole];
    expect(f.host.stage(aliceChief, "t1", { changes: [{ bot_id: aliceTarget.id, skill_name: sSole, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    expect(aliceTarget.assignedSkills).toEqual([]);
    const msgSole = f.messages.at(-1)!;
    expect(f.host.undo(aliceChief.id, "t1", { id: msgSole.id, card: msgSole.card } as never, msgSole.card.skillRequest as SkillRequestCardData))
      .toEqual({ claimed: true, state: "undone" });
    expect(aliceTarget.assignedSkills).toEqual([sSole]);

    expect(f.host.stage(aliceChief, "t1", { changes: [{ bot_id: aliceTarget.id, skill_name: sSole, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    aliceTarget.visibility = "everyone";
    const msgWidened = f.messages.at(-1)!;
    expect(f.host.undo(aliceChief.id, "t1", { id: msgWidened.id, card: msgWidened.card } as never, msgWidened.card.skillRequest as SkillRequestCardData))
      .toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE });
    expect(aliceTarget.assignedSkills).toEqual([]);

    aliceTarget.visibility = { people: ["alice@example.test"] };
    aliceTarget.assignedSkills = [sSole];
    aliceBackup.assignedSkills = [sSole];
    expect(f.host.stage(aliceChief, "t1", { changes: [{ bot_id: aliceTarget.id, skill_name: sSole, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    aliceTarget.visibility = "everyone";
    const msgOtherWidened = f.messages.at(-1)!;
    expect(f.host.undo(aliceChief.id, "t1", { id: msgOtherWidened.id, card: msgOtherWidened.card } as never, msgOtherWidened.card.skillRequest as SkillRequestCardData))
      .toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE });

    aliceTarget.visibility = { people: ["alice@example.test"] };
    f.bots.delete(aliceChief.id);
    expect(f.host.undo(aliceChief.id, "t1", { id: msgOtherWidened.id, card: msgOtherWidened.card } as never, msgOtherWidened.card.skillRequest as SkillRequestCardData))
      .toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE });
  });

  it("rolls back applied changes when card append or card patch persistence throws", () => {
    const sEvery = seedLib("lib-card-every", { everyBot: true });
    const sDirect = seedLib("lib-card-direct");

    const fCard = createFixture({ throwAppend: () => true });
    const cardErr = fCard.host.stage(fCard.chief, "t1", { changes: [
      { bot_id: fCard.ada.id, skill_name: sDirect, on: true },
      { bot_id: fCard.bea.id, skill_name: sEvery, on: false },
    ] }, "full-access");
    expect(cardErr).toMatchObject({ status: 500, body: { state: "failed" } });
    expect(cardErr.body.error).toContain("Could not save the card (ENOSPC).");
    expect(cardErr.body.error).toContain("Nothing was changed.");
    expect(fCard.ada.assignedSkills).toEqual([]);
    expect(librarySkillOptOuts(fCard.bea.id, DATA_DIR).has(sEvery)).toBe(false);

    let failPatch = true;
    const fPatch = createFixture({ mode: "ask", throwPatchMessage: () => failPatch });
    expect(fPatch.host.stage(fPatch.chief, "t1", { changes: [
      { bot_id: fPatch.ada.id, skill_name: sDirect, on: true },
      { bot_id: fPatch.bea.id, skill_name: sEvery, on: false },
    ] }, "full-access")).toMatchObject({ status: 201, body: { state: "pending" } });
    expect(fPatch.approve()).toMatchObject({ claimed: true, status: 500, error: expect.stringContaining("Nothing was changed.") });
    expect(fPatch.ada.assignedSkills).toEqual([]);
    expect(librarySkillOptOuts(fPatch.bea.id, DATA_DIR).has(sEvery)).toBe(false);
    failPatch = false;
    expect(fPatch.approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(fPatch.ada.assignedSkills).toEqual([sDirect]);
    expect(librarySkillOptOuts(fPatch.bea.id, DATA_DIR).has(sEvery)).toBe(true);

    let failRollbackPatch = false;
    const fPartial = createFixture({
      throwAppend: () => { failRollbackPatch = true; return true; },
      onPatch: (bot) => {
        if (failRollbackPatch && bot.name === "Ada") throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      },
    });
    const partialErr = fPartial.host.stage(fPartial.chief, "t1", { changes: [
      { bot_id: fPartial.ada.id, skill_name: sDirect, on: true },
      { bot_id: fPartial.bea.id, skill_name: sEvery, on: false },
    ] }, "full-access");
    expect(partialErr).toMatchObject({ status: 500, body: { state: "failed" } });
    expect(partialErr.body.error).toContain("Could not save the card (ENOSPC).");
    expect(partialErr.body.error).toContain("still changed");
    expect(partialErr.body.error).toContain(`Ada, "${sDirect}"`);
    expect(partialErr.body.error).not.toContain("Nothing was changed");
    expect(fPartial.ada.assignedSkills).toEqual([sDirect]);
    expect(librarySkillOptOuts(fPartial.bea.id, DATA_DIR).has(sEvery)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports opt-out rollback failures without claiming nothing changed, and rolls back on record write permission errors", () => {
    const sEvery = seedLib("lib-dual-dirty", { everyBot: true });
    const sExtra = seedLib("lib-extra");
    const optDir = (botId: string) => join(DATA_DIR, "skill-state", botId);
    const fDirty = createFixture({
      throwPatchForName: "Ada",
      onPatch: (bot) => {
        if (bot.name === "Ada") chmodSync(optDir(bot.id), 0o500);
      },
    });
    fDirty.ada.assignedSkills = [sEvery, sExtra];
    mkdirSync(optDir(fDirty.ada.id), { recursive: true, mode: 0o700 });
    try {
      const res = fDirty.host.stage(fDirty.chief, "t1", { changes: [{ bot_id: fDirty.ada.id, skill_name: sEvery, on: false }] }, "full-access");
      expect(res).toMatchObject({ status: 422, body: { state: "failed" } });
      expect(res.body.error).not.toContain("Nothing was changed");
      expect(res.body.error).toContain("opt-out file could not be restored");
      expect(res.body.error).toContain("still changed");
      expect(fDirty.ada.assignedSkills).toEqual([sEvery, sExtra]);
      expect(librarySkillOptOuts(fDirty.ada.id, DATA_DIR).has(sEvery)).toBe(true);
    } finally {
      chmodSync(optDir(fDirty.ada.id), 0o700);
    }

    const teammateDir = join(DATA_DIR, "teammate-skills");
    mkdirSync(teammateDir, { recursive: true, mode: 0o700 });
    const sDirect = seedLib("lib-rec-fail");
    const fRec = createFixture({
      onPatch: (bot) => {
        if (bot.name === "Ada") chmodSync(teammateDir, 0o500);
      },
    });
    try {
      const recErr = fRec.host.stage(fRec.chief, "t1", { changes: [
        { bot_id: fRec.bea.id, skill_name: sEvery, on: false },
        { bot_id: fRec.ada.id, skill_name: sDirect, on: true },
      ] }, "full-access");
      expect(recErr).toMatchObject({ status: 500, body: { state: "failed" } });
      expect(recErr.body.error).toContain("Could not save the change (EACCES).");
      expect(recErr.body.error).toContain("Nothing was changed.");
      expect(fRec.ada.assignedSkills).toEqual([]);
      expect(librarySkillOptOuts(fRec.bea.id, DATA_DIR).has(sEvery)).toBe(false);
    } finally {
      chmodSync(teammateDir, 0o700);
    }

    const fResolve = createFixture({ mode: "ask" });
    expect(fResolve.host.stage(fResolve.chief, "t1", { changes: [
      { bot_id: fResolve.ada.id, skill_name: sDirect, on: true },
      { bot_id: fResolve.bea.id, skill_name: sEvery, on: false },
    ] }, "full-access")).toMatchObject({ status: 201, body: { state: "pending" } });
    chmodSync(teammateDir, 0o500);
    try {
      const err = fResolve.approve();
      expect(err).toMatchObject({ claimed: true, status: 500, error: expect.stringContaining("Nothing was changed.") });
      expect(fResolve.ada.assignedSkills).toEqual([]);
      expect(librarySkillOptOuts(fResolve.bea.id, DATA_DIR).has(sEvery)).toBe(false);
      expect(fResolve.card().held).toContain("Nothing was changed.");
    } finally {
      chmodSync(teammateDir, 0o700);
    }
    expect(fResolve.approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(fResolve.ada.assignedSkills).toEqual([sDirect]);
    expect(librarySkillOptOuts(fResolve.bea.id, DATA_DIR).has(sEvery)).toBe(true);
  });

  it("refuses read-only stand-in bots without creating opt-out files or cards", () => {
    const standIn = { id: uid("standin-target"), name: "RemoteBot", color: "green", home: { placeId: "remote-1", placeName: "Work Mac" } } as unknown as BotRecord;
    const fApply = createFixture({ extraBots: [standIn] });
    const sEvery = seedLib("lib-standin-every", { everyBot: true });
    const sAssign = seedLib("lib-standin-assign");

    expect(fApply.host.stage(fApply.chief, "t1", { changes: [{ bot_id: standIn.id, skill_name: sEvery, on: false }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("Work Mac") } });
    expect(existsSync(join(DATA_DIR, "skill-state", standIn.id, "library-opt-out.json"))).toBe(false);

    expect(fApply.host.stage(fApply.chief, "t1", { changes: [{ bot_id: standIn.id, skill_name: sAssign, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("Work Mac") } });

    const fAsk = createFixture({ mode: "ask", extraBots: [standIn] });
    expect(fAsk.host.stage(fAsk.chief, "t1", { changes: [{ bot_id: standIn.id, skill_name: sAssign, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining("Work Mac") } });
    expect(fAsk.messages).toHaveLength(0);
  });

  it("checks Chief audience for department-inherited learned skills and Undo symmetry", () => {
    const dept = uid("dept-fin");
    ensureSections([dept]);
    const adminBot = { id: uid("adm-db"), name: "AdminDeptBot", color: "green", section: dept, visibility: "admins" } as BotRecord;
    const adminPeer = { id: uid("adm-dp"), name: "AdminDeptPeer", color: "blue", section: dept, visibility: "admins" } as BotRecord;
    const openBot = { id: uid("open-db"), name: "OpenDeptBot", color: "yellow", section: dept, visibility: "everyone" } as BotRecord;
    const adminChief = { id: uid("adm-chief"), name: "AdminChief", color: "purple", chiefOfStaff: true, visibility: "admins" } as BotRecord;
    const f = createFixture({ extraBots: [adminBot, adminPeer, openBot, adminChief] });

    const sDept = seedLib("learned-dept", { source: "learn:private" });
    expect(setLibrarySkillDepartments(sDept, [dept])).toEqual({ departments: [dept] });
    setLibrarySkillOptOut(openBot.id, sDept, true, DATA_DIR);

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: adminBot.id, skill_name: sDept, on: false }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${sDept}"`) } });
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: openBot.id, skill_name: sDept, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { error: expect.stringContaining(`no skill named "${sDept}"`) } });
    expect(f.messages).toHaveLength(0);
    expect(f.grantOf(adminBot, sDept)).toBe("department");
    expect(f.grantOf(openBot, sDept)).toBeNull();

    expect(f.host.stage(adminChief, "t1", { changes: [{ bot_id: openBot.id, skill_name: sDept, on: true }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    expect(f.grantOf(openBot, sDept)).toBe("department");
    setLibrarySkillOptOut(openBot.id, sDept, true, DATA_DIR);

    const undoAs = (actor: BotRecord) => {
      const m = f.messages.at(-1)!;
      return f.host.undo(actor.id, "t1", { id: m.id, card: m.card } as never, m.card.skillRequest as SkillRequestCardData);
    };
    expect(f.host.stage(adminChief, "t1", { changes: [{ bot_id: adminBot.id, skill_name: sDept, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    adminChief.visibility = "everyone";
    expect(undoAs(adminChief)).toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE });
    expect(librarySkillOptOuts(adminBot.id, DATA_DIR).has(sDept)).toBe(true);

    adminChief.visibility = "admins";
    expect(undoAs(adminChief)).toEqual({ claimed: true, state: "undone" });
    setLibrarySkillOptOut(adminPeer.id, sDept, true, DATA_DIR);

    expect(f.host.stage(adminChief, "t1", { changes: [{ bot_id: adminBot.id, skill_name: sDept, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    adminChief.visibility = "everyone";
    expect(undoAs(adminChief)).toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE });
    expect(librarySkillOptOuts(adminBot.id, DATA_DIR).has(sDept)).toBe(true);
  });

  it("rejects Undo with UNDO_STALE when everyBot or department inheritance changes after apply", () => {
    const ops = uid("stale-ops");
    ensureSections([ops]);
    const stale = { claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE };

    const f1 = createFixture();
    const sAssignEvery = seedLib("stale-en-every");
    expect(f1.host.stage(f1.chief, "t1", { changes: [{ bot_id: f1.ada.id, skill_name: sAssignEvery, on: true }] }, "full-access").status).toBe(201);
    expect(setLibrarySkillEveryBot(sAssignEvery, true)).not.toHaveProperty("error");
    expect(f1.undo()).toMatchObject(stale);
    expect(f1.ada.assignedSkills).toEqual([sAssignEvery]);
    expect(librarySkillOptOuts(f1.ada.id, DATA_DIR).has(sAssignEvery)).toBe(false);
    expect(readSkillLibraryIndex(skillsLibraryRoot(DATA_DIR))[sAssignEvery]!.everyBot).toBe(true);

    const f2 = createFixture();
    f2.ada.section = ops;
    const sAssignDept = seedLib("stale-en-dept");
    expect(f2.host.stage(f2.chief, "t1", { changes: [{ bot_id: f2.ada.id, skill_name: sAssignDept, on: true }] }, "full-access").status).toBe(201);
    expect(setLibrarySkillDepartments(sAssignDept, [ops])).toEqual({ departments: [ops] });
    expect(f2.undo()).toMatchObject(stale);
    expect(f2.ada.assignedSkills).toEqual([sAssignDept]);
    expect(librarySkillOptOuts(f2.ada.id, DATA_DIR).has(sAssignDept)).toBe(false);

    const f3 = createFixture();
    const sEveryOff = seedLib("stale-dis-every", { everyBot: true });
    expect(f3.host.stage(f3.chief, "t1", { changes: [{ bot_id: f3.bea.id, skill_name: sEveryOff, on: false }] }, "full-access").status).toBe(201);
    expect(setLibrarySkillEveryBot(sEveryOff, false)).not.toHaveProperty("error");
    expect(f3.undo()).toMatchObject(stale);
    expect(librarySkillOptOuts(f3.bea.id, DATA_DIR).has(sEveryOff)).toBe(true);
    expect(f3.bea.assignedSkills).toBeUndefined();

    const f4 = createFixture();
    f4.bea.section = ops;
    const sDeptOff = seedLib("stale-dis-dept");
    expect(setLibrarySkillDepartments(sDeptOff, [ops])).toEqual({ departments: [ops] });
    expect(f4.host.stage(f4.chief, "t1", { changes: [{ bot_id: f4.bea.id, skill_name: sDeptOff, on: false }] }, "full-access").status).toBe(201);
    expect(setLibrarySkillDepartments(sDeptOff, [])).toEqual({ departments: [] });
    expect(f4.undo()).toMatchObject(stale);
    expect(librarySkillOptOuts(f4.bea.id, DATA_DIR).has(sDeptOff)).toBe(true);
    expect(f4.bea.assignedSkills).toBeUndefined();

    const f5 = createFixture();
    const sKeep = seedLib("stale-batch-keep");
    const sDrift = seedLib("stale-batch-drift");
    expect(f5.host.stage(f5.chief, "t1", { changes: [
      { bot_id: f5.ada.id, skill_name: sKeep, on: true },
      { bot_id: f5.bea.id, skill_name: sDrift, on: true },
    ] }, "full-access").status).toBe(201);
    expect(setLibrarySkillEveryBot(sDrift, true)).not.toHaveProperty("error");
    expect(f5.undo()).toMatchObject(stale);
    expect(f5.ada.assignedSkills).toEqual([sKeep]);
    expect(f5.bea.assignedSkills).toEqual([sDrift]);
  });

  it("refuses teammate mutations when library-opt-out.json is corrupt or unreadable without overwriting it", () => {
    const f = createFixture();
    const sEvery = seedLib("strict-optout-every", { everyBot: true });
    const sDirect = seedLib("strict-optout-direct");
    const optOutDir = join(DATA_DIR, "skill-state", f.bea.id);
    const optOutPath = join(optOutDir, "library-opt-out.json");
    mkdirSync(optOutDir, { recursive: true });
    writeFileSync(optOutPath, "{not-valid-json");

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: sEvery, on: false }] }, "full-access"))
      .toMatchObject({ status: 422, body: { state: "failed", error: expect.stringContaining("could not save") } });
    expect(readFileSync(optOutPath, "utf8")).toBe("{not-valid-json");

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: sDirect, on: true }] }, "full-access"))
      .toMatchObject({ status: 422, body: { state: "failed", error: expect.stringContaining("could not save") } });
    expect(f.bea.assignedSkills).toBeUndefined();
    expect(readFileSync(optOutPath, "utf8")).toBe("{not-valid-json");

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      writeFileSync(optOutPath, JSON.stringify(["existing-other-skill"]));
      chmodSync(optOutPath, 0o000);
      try {
        expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: sEvery, on: false }] }, "full-access"))
          .toMatchObject({ status: 422, body: { state: "failed", error: expect.stringContaining("EACCES") } });
        expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: f.bea.id, skill_name: sDirect, on: true }] }, "full-access"))
          .toMatchObject({ status: 422, body: { state: "failed", error: expect.stringContaining("EACCES") } });
        expect(f.bea.assignedSkills).toBeUndefined();
      } finally {
        chmodSync(optOutPath, 0o600);
      }
      expect(JSON.parse(readFileSync(optOutPath, "utf8"))).toEqual(["existing-other-skill"]);
    }
  });

  it("keeps Undo available when disabling a department-inherited learned skill removes the Chief's only audience match", () => {
    const dept = uid("dept-undo-match");
    ensureSections([dept]);
    const openBot = { id: uid("open-undo"), name: "OpenUndoBot", color: "yellow", section: dept, visibility: "everyone" } as BotRecord;
    const adminBot = { id: uid("adm-undo"), name: "AdminUndoBot", color: "green", section: dept, visibility: "admins" } as BotRecord;
    const f = createFixture({ extraBots: [openBot, adminBot] });

    const sDept = seedLib("learned-dept-undo", { source: "learn:private" });
    expect(setLibrarySkillDepartments(sDept, [dept])).toEqual({ departments: [dept] });

    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: openBot.id, skill_name: sDept, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    expect(f.grantOf(openBot, sDept)).toBeNull();
    expect(f.grantOf(adminBot, sDept)).toBe("department");

    expect(f.undo()).toEqual({ claimed: true, state: "undone" });
    expect(f.grantOf(openBot, sDept)).toBe("department");

    // If openBot is narrowed to admins after disable, an everyone Chief still cannot Undo via priorAudience.
    expect(f.host.stage(f.chief, "t1", { changes: [{ bot_id: openBot.id, skill_name: sDept, on: false }] }, "full-access"))
      .toMatchObject({ status: 201, body: { state: "applied" } });
    openBot.visibility = "admins";
    expect(f.undo()).toMatchObject({ claimed: true, state: "invalid", status: 409, stale: true, error: UNDO_STALE });
    expect(f.grantOf(openBot, sDept)).toBeNull();
  });

  it("keeps grants and Undo intact when a post-append hook throws after the direct-apply receipt was stored", () => {
    const f = createFixture({ throwAfterAppend: () => true });
    const sDirect = seedLib("post-append-direct");
    const sEvery = seedLib("post-append-every", { everyBot: true });

    expect(f.host.stage(f.chief, "t1", { changes: [
      { bot_id: f.ada.id, skill_name: sDirect, on: true },
      { bot_id: f.bea.id, skill_name: sEvery, on: false },
    ] }, "full-access")).toMatchObject({ status: 201, body: { state: "applied", changes: 2 } });

    expect(f.messages).toHaveLength(1);
    expect(f.ada.assignedSkills).toEqual([sDirect]);
    expect(librarySkillOptOuts(f.bea.id, DATA_DIR).has(sEvery)).toBe(true);
    expect(existsSync(join(DATA_DIR, "teammate-skills", `${f.messages[0]!.card.requestId}.json`))).toBe(true);

    expect(f.undo()).toEqual({ claimed: true, state: "undone" });
    expect(f.ada.assignedSkills).toEqual([]);
    expect(librarySkillOptOuts(f.bea.id, DATA_DIR).has(sEvery)).toBe(false);
  });
});
