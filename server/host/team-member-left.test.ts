import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createAttachmentReferences } from "../attachment-references.ts";
import { personKey } from "../person-key.ts";
import { rowsOfConversations } from "../testing/message-rows-fixture.ts";
import { TEAM_READER, VaultStore } from "../vault-store.ts";
import { createUploadOwners } from "./member-uploads.ts";
import { createTeamMemberLeft, type TeamMemberLeftDeps } from "./team-member-left.ts";

const BOB = "bob@acme.test";
const bob = personKey({ id: "", email: BOB });
const name = (n: number) => `0000000${n}-0000-4000-8000-000000000000.txt`;

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-member-left-"));
  const attachments = join(dataDir, "attachments");
  mkdirSync(attachments, { recursive: true });
  const messages = new Map<string, unknown[]>();
  const bots = [
    { id: "scout", tasks: [{ threadId: "scout-main" }, { threadId: "bob-private" }] },
    { id: "bobs-mausbot", defaultBot: { person: BOB }, tasks: [{ threadId: "mausbot-main" }, { threadId: "mausbot-second" }] },
  ];
  const deleted: string[] = [];
  const deletedBots: string[] = [];
  const working = new Set<string>();
  const routines: Array<{ id: string; name: string; botId: string; home: string | null; writer: string | undefined; files: string[] }> = [];
  const handed: Array<[string, string]> = [];
  const rows: unknown[] = [];
  const vault = new VaultStore({ dataDir });
  const deps: TeamMemberLeftDeps = {
    dataDir,
    store: { get bots() { return bots; }, messagesFor: (threadId) => messages.get(threadId) ?? [] },
    openedBy: () => ["bob-private"],
    privateTo: (threadId) => threadId === "bob-private" ? bob : null,
    prepareFolderRemoval: () => {},
    revokeSessions: () => 1,
    busy: () => false,
    stop: async () => {},
    stopBot: async (botId) => { working.delete(botId); },
    deleteTasks: (_botId, threadIds) => {
      for (const threadId of threadIds) messages.delete(threadId);
      return { deleted: threadIds };
    },
    deleteBot: async (botId) => {
      if (working.has(botId)) return false;
      const index = bots.findIndex((bot) => bot.id === botId);
      for (const task of bots[index]!.tasks) messages.delete(task.threadId);
      bots.splice(index, 1);
      deletedBots.push(botId);
      return true;
    },
    references: createAttachmentReferences({ rows: rowsOfConversations(messages) }),
    deleteAttachments: (files) => { deleted.push(...files); },
    eraseBrowsers: async () => true,
    forgetConnections: () => {},
    forgetSecrets: (person) => { vault.forgetPerson(person); },
    routines: () => routines,
    deleteRoutine: (id) => { routines.splice(routines.findIndex((routine) => routine.id === id), 1); },
    handRoutine: (id, left) => { handed.push([id, left]); },
    forgetOnBots: () => 0,
    record: (row) => { rows.push(row); },
  };
  const file = (n: number) => { writeFileSync(join(attachments, name(n)), "x"); return name(n); };
  return { dataDir, attachments, messages, bots, deleted, deletedBots, working, deps, file, routines, handed, rows, vault };
}

describe("createTeamMemberLeft", () => {
  it("records private folder cleanup before an interrupted revocation", async () => {
    const fx = fixture();
    const recorded: string[] = [];
    const leave = createTeamMemberLeft({
      ...fx.deps,
      prepareFolderRemoval: person => recorded.push(person),
      revokeSessions() { throw new Error("interrupted"); },
    });
    await expect(leave(BOB)).rejects.toThrow("interrupted");
    expect(recorded).toEqual([bob]);
  });

  it("deletes the routines in their private chats with the files only those used, and leaves the shared ones they wrote to nobody", async () => {
    const fx = fixture();
    const own = fx.file(1), shared = fx.file(2);
    fx.routines.push(
      { id: "kumquat", name: "Kumquat", botId: "scout", home: bob, writer: undefined, files: [own] },
      { id: "standup", name: "Standup", botId: "scout", home: null, writer: bob, files: [shared] },
      { id: "tally", name: "Tally", botId: "ledger", home: null, writer: bob, files: [] },
      { id: "theirs", name: "Theirs", botId: "scout", home: null, writer: "p_someone_else_entirely", files: [] },
    );
    const result = await createTeamMemberLeft({ ...fx.deps, openedBy: () => [] })(BOB);
    expect(fx.routines.map((routine) => routine.id)).toEqual(["standup", "tally", "theirs"]);
    expect(fx.handed).toEqual([["standup", bob], ["tally", bob]]);
    expect(fx.rows).toEqual([
      { category: "bot", action: "routine.handover", target: { kind: "routine", id: "standup", name: "Standup" }, after: { owner: null } },
      { category: "bot", action: "routine.handover", target: { kind: "routine", id: "tally", name: "Tally" }, after: { owner: null } },
      { category: "people", action: "member.left", target: { kind: "person", name: BOB }, after: { botsHandedBack: 0, routinesHandedOver: 2 } },
    ]);
    expect(fx.deleted).toEqual([own]);
    expect(result).toMatchObject({ routines: 1, routinesHandedOver: 2 });
  });

  it("deletes nothing, routines included, when it can't say which conversations they shared", async () => {
    const fx = fixture();
    fx.messages.set("bob-private", [{ text: "hi" }]);
    fx.routines.push({ id: "r1", name: "Daily", botId: "scout", home: bob, writer: bob, files: [] }, { id: "r2", name: "Weekly", botId: "scout", home: null, writer: bob, files: [] });
    const paused: string[] = [];
    fx.deps.pauseRoutine = (id) => { paused.push(id); if (paused.length === 1) throw new Error("not saved"); };
    fx.deps.sharesLeft = () => { throw new Error("unreadable"); };
    await expect(createTeamMemberLeft(fx.deps)(BOB)).rejects.toThrow("unreadable");
    expect([fx.routines.length, fx.handed, fx.messages.has("bob-private"), fx.deletedBots]).toEqual([2, [["r2", bob]], true, []]);
    expect(paused, "theirs alone runs no more; the shared place's does, as nobody's").toEqual(["r1"]);
  });

  it("pauses their private routines and tries every shared one when one can't be handed over", async () => {
    const fx = fixture(), paused: string[] = [], shares: string[] = [];
    fx.routines.push({ id: "r1", name: "Daily", botId: "scout", home: bob, writer: bob, files: [] }, { id: "r2", name: "Weekly", botId: "scout", home: null, writer: bob, files: [] }, { id: "r3", name: "Monthly", botId: "scout", home: null, writer: bob, files: [] });
    fx.deps.pauseRoutine = (id) => { paused.push(id); };
    fx.deps.sharesLeft = (person) => { shares.push(person); };
    const hand = fx.deps.handRoutine;
    fx.deps.handRoutine = (id, left) => { if (id === "r2") throw new Error("not saved"); hand(id, left); };
    await expect(createTeamMemberLeft(fx.deps)(BOB)).rejects.toThrow("not saved");
    expect([paused, fx.handed, fx.routines.length, shares]).toEqual([["r1"], [["r3", bob]], 3, []]);
    expect(fx.rows.filter((row) => (row as { action: string }).action === "routine.handover")).toHaveLength(1);
  });

  it("deletes the departing member's own MausBot with its chats, and counts them", async () => {
    const fx = fixture();
    fx.messages.set("mausbot-main", [{ role: "user", text: "LC-L2-MAIN-9081" }]);
    const result = await createTeamMemberLeft(fx.deps)(BOB);
    expect(fx.deletedBots).toEqual(["bobs-mausbot"]);
    expect(fx.bots.map((bot) => bot.id)).toEqual(["scout"]);
    expect(result).toMatchObject({ chats: 3, bots: 1 });
  });

  it("stops the departing member's MausBot at work (a routine, a room turn) before deleting it", async () => {
    const fx = fixture();
    fx.working.add("bobs-mausbot");
    const result = await createTeamMemberLeft(fx.deps)(BOB);
    expect(fx.deletedBots).toEqual(["bobs-mausbot"]);
    expect(result).toMatchObject({ bots: 1, botsKept: 0 });
  });

  it("reports a MausBot it could not delete", async () => {
    const fx = fixture();
    const result = await createTeamMemberLeft({ ...fx.deps, deleteBot: async () => false })(BOB);
    expect(result).toMatchObject({ bots: 0, botsKept: 1 });
  });

  it("deletes a sent file its chat names by its full path, and keeps one another chat still uses", async () => {
    const fx = fixture();
    const sent = fx.file(1), shared = fx.file(2);
    fx.messages.set("bob-private", [{ role: "user", text: `<attached-file path="${join(fx.attachments, sent)}" name="a.txt"/> and ${join(fx.attachments, shared)}` }]);
    fx.messages.set("scout-main", [{ role: "user", text: `<attached-file path="${join(fx.attachments, shared)}"/>` }]);
    const result = await createTeamMemberLeft(fx.deps)(BOB);
    expect(fx.deleted).toEqual([sent]);
    expect(result.files).toBe(1);
  });

  it("deletes a file the member uploaded and never sent", async () => {
    const fx = fixture();
    const unsent = fx.file(3), used = fx.file(4);
    const owners = createUploadOwners(fx.dataDir);
    owners.note(bob, unsent, bob);
    owners.note(bob, used, bob);
    fx.messages.set("scout-main", [{ role: "user", text: `![x](/api/attachments/${used})` }]);
    const result = await createTeamMemberLeft(fx.deps)(BOB);
    expect(fx.deleted).toEqual([unsent]);
    expect(result.files).toBe(1);
    expect(existsSync(join(fx.dataDir, "people", bob))).toBe(false);
  });

  it("deletes the secrets they typed into cards in their own chats, and nobody else's, and says nothing of them", async () => {
    const fx = fixture();
    const ada = personKey({ id: "", email: "ada@acme.test" });
    const own = (person: string) => fx.vault.saveSecret({ name: "Stripe secret key", value: `sk_test_fake-${person}`, source: "card", bots: ["scout"], person });
    const theirs = own(bob), hers = own(ada);
    const team = fx.vault.saveSecret({ name: "Stripe secret key", value: "sk_test_fake-team", source: "settings", bots: "all" });
    await createTeamMemberLeft(fx.deps)(BOB);
    expect(fx.vault.secret(theirs.id)).toBeNull();
    expect(fx.vault.secret(hers.id)).not.toBeNull();
    expect(fx.vault.listSecrets(TEAM_READER).map((one) => one.id)).toEqual([team.id]);
    expect(new VaultStore({ dataDir: fx.dataDir }).secret(theirs.id), "and from the disk").toBeNull();
    expect(JSON.stringify(fx.rows)).not.toContain("Stripe");
  });
});
