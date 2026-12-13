import { describe, expect, it, vi } from "vitest";

import type { OptionCardData } from "../../shared/wire.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { DATA_DIR } from "../config.ts";
import { applySkillWriteWithReceipt, listSkills, listStagedSkillWrites, readSkillFile, rejectStagedSkillWrite } from "../skills.ts";
import { resumableCards } from "./resumable-cards.ts";
import { createSkillBatchHost } from "./skill-batch-host.ts";

const THREAD = "thread-batch";
const skillMd = (name: string) => `---\nname: ${name}\ndescription: Reviews ${name}.\n---\n\n# ${name}\n`;

type Row = Message & { card: OptionCardData };

function cardStore() {
  const rows: Row[] = [];
  return {
    rows,
    messagesFor: () => rows,
    activePath: () => rows,
    appendMessage(_threadId: string, message: Omit<Message, "id" | "at">) {
      const row = { ...message, id: `m${rows.length + 1}`, at: rows.length + 1 } as Row;
      rows.push(row);
      return row;
    },
    patchMessage(_threadId: string, messageId: string, patch: Partial<Message>) {
      const index = rows.findIndex((row) => row.id === messageId);
      if (index < 0) return null;
      rows[index] = { ...rows[index]!, ...patch };
      return rows[index]!;
    },
  };
}

function fixture(store = cardStore(), node: { answered?: boolean } = {}) {
  const id = `batch-${Math.random().toString(36).slice(2, 10)}`;
  const from = { id, name: "Batch tester", color: "blue", threadId: THREAD } as BotRecord;
  const answers: string[] = [];
  const noteSkillChange = vi.fn();
  const host = createSkillBatchHost({
    store: store as unknown as Store,
    dataDir: DATA_DIR,
    editable: () => false,
    read: () => null,
    noteSkillChange,
    // A turn that already took its answer refuses a second one, and says so only when asked.
    answerCardNode: (_threadId, _messageId, text, alreadyAnswered) => {
      if (node.answered) return alreadyAnswered === true;
      answers.push(text);
      return true;
    },
  });
  return { store, from, host, answers, noteSkillChange };
}

async function propose(f: ReturnType<typeof fixture>, names: string[]) {
  const result = await f.host.stage({
    from: f.from,
    threadId: THREAD,
    value: { skills: names.map((name) => ({ action: "create", skill_md: skillMd(name), source: "conversation" })) },
    direct: null,
    importBody: async (item) => item,
    personRules: () => [],
    applyDirect: () => { throw new Error("not direct"); },
  });
  expect(result.status).toBe(201);
  return f.store.rows[0]!;
}

function decision(row: Row, decisions: Record<string, "allow" | "deny">) {
  const batch = row.card.skillBatch!;
  return {
    botId: batch.botId,
    botName: "Batch tester",
    threadId: THREAD,
    requestId: batch.batchId,
    behavior: "allow" as const,
    decisions,
    reviewedSha256ByStage: Object.fromEntries(batch.items.map((item) => [item.stagedId, item.sha256!])),
  };
}

describe("skill batch host", () => {
  it("releases pending stages when the card is dismissed", async () => {
    const f = fixture();
    const row = await propose(f, ["cancel-one", "cancel-two"]);
    const batch = row.card.skillBatch!;
    expect(listStagedSkillWrites(batch.botId)).toHaveLength(2);
    const dismissed = { ...row, card: { ...row.card, dismissed: true } };
    expect(f.host.resolve(decision(dismissed, {}), dismissed, dismissed.card)).toMatchObject({ claimed: true, alreadySettled: true });
    expect(listStagedSkillWrites(batch.botId)).toEqual([]);
    expect(f.store.rows[0]!.card.skillBatch!.items.map((item) => item.status)).toEqual(["rejected", "rejected"]);
  });

  it("keeps successful writes when another item fails and continues with later items", async () => {
    const f = fixture();
    const row = await propose(f, ["batch-one", "batch-two", "batch-three"]);
    const batch = row.card.skillBatch!;
    expect(rejectStagedSkillWrite(batch.botId, batch.items[1]!.stagedId)).toEqual({ rejected: true });

    const resolved = f.host.resolve(decision(row, Object.fromEntries(batch.items.map((item) => [item.stagedId, "allow"]))), row, row.card);
    expect(resolved).toMatchObject({ claimed: true, outcome: "allowed-once" });
    const settled = f.store.rows[0]!.card.skillBatch!;
    expect(settled.items.map((item) => item.status)).toEqual(["applied", "failed", "applied"]);
    expect(settled.items[1]!.error).toContain("no such staged skill");
    expect(listSkills(batch.botId).map((skill) => skill.name).sort()).toEqual(["batch-one", "batch-three"]);
    for (const item of [settled.items[0]!, settled.items[2]!]) expect(readSkillFile(batch.botId, item.name)).toBe(item.preview);
    expect(f.store.rows[0]!.card).toMatchObject({ answered: "allow", options: [] });
  });

  it("reconciles a completed batch once after a restart and keeps applied items out of the replay", async () => {
    const f = fixture();
    const row = await propose(f, ["restart-one", "restart-two"]);
    const first = row.card.skillBatch!.items[0]!;
    const partial = f.host.resolve(decision(row, { [first.stagedId]: "allow" }), row, row.card);
    expect(partial).toMatchObject({ claimed: true });
    expect(f.store.rows[0]!.card.skillBatch!.items.map((item) => item.status)).toEqual(["applied", "pending"]);

    const restarted = fixture(f.store);
    const current = restarted.store.rows[0]!;
    const second = current.card.skillBatch!.items[1]!;
    // Nobody decided the second item yet, so the card still waits for the person.
    expect(restarted.host.resumeRequest(THREAD, current.card.skillBatch!.batchId)).toBe(false);
    expect(restarted.host.resolve(decision(current, { [second.stagedId]: "allow" }), current, current.card)).toMatchObject({ claimed: true });
    expect(listSkills(current.card.skillBatch!.botId).map((skill) => skill.name).sort()).toEqual(["restart-one", "restart-two"]);
    expect(listStagedSkillWrites(current.card.skillBatch!.botId)).toEqual([]);

    expect(restarted.host.resumeRequest(THREAD, current.card.skillBatch!.batchId)).toBe(true);
    expect(restarted.answers).toHaveLength(1);
    expect(restarted.answers[0]).toContain("2 applied");
    expect(restarted.answers[0]).toContain("verify the applied skills");
    expect(restarted.store.rows[0]!.card.skillBatch!.resumed).toBe(true);
    expect(restarted.host.resumeRequest(THREAD, current.card.skillBatch!.batchId)).toBe(false);
    expect(restarted.answers).toHaveLength(1);
    expect(resumableCards(restarted.store as unknown as Pick<Store, "activePath">, THREAD, 0)).toEqual([]);
  });

  it("continues the items a person already authorized after a restart", async () => {
    const f = fixture();
    const row = await propose(f, ["auth-one", "auth-two"]);
    const batch = row.card.skillBatch!;
    const [first, second] = batch.items;
    // The card a restart finds: the first write landed, both decisions are recorded, the second write never ran.
    expect(applySkillWriteWithReceipt(batch.botId, { id: first!.stagedId, sha256: first!.sha256!, referencesSha256: first!.referencesSha256 }, () => {})).not.toHaveProperty("error");
    f.store.rows[0] = { ...row, card: { ...row.card, skillBatch: { ...batch, items: [{ ...first!, decision: "allow", status: "applied" }, { ...second!, decision: "allow" }] } } };

    expect(f.host.resumeRequest(THREAD, batch.batchId)).toBe(true);
    expect(listSkills(batch.botId).map((skill) => skill.name).sort()).toEqual(["auth-one", "auth-two"]);
    expect(listStagedSkillWrites(batch.botId)).toEqual([]);
    expect(f.answers).toHaveLength(1);
    expect(f.answers[0]).toContain("2 applied");
    expect(f.store.rows[0]!.card.skillBatch!.resumed).toBe(true);
  });

  it("records the continuation without sending it twice when the card could not record it", async () => {
    const f = fixture();
    const row = await propose(f, ["once-one", "once-two"]);
    const batch = row.card.skillBatch!;
    expect(f.host.resolve(decision(row, Object.fromEntries(batch.items.map((item) => [item.stagedId, "allow"]))), row, row.card)).toMatchObject({ claimed: true, outcome: "allowed-once" });

    const patch = vi.spyOn(f.store, "patchMessage").mockReturnValue(null as never);
    expect(f.host.resumeRequest(THREAD, batch.batchId)).toBe(false);
    patch.mockRestore();
    expect(f.answers).toHaveLength(1);

    // The turn already took the answer: the retry records it instead of sending a second continuation.
    const retry = fixture(f.store, { answered: true });
    expect(retry.host.resumeRequest(THREAD, batch.batchId)).toBe(true);
    expect(retry.answers).toEqual([]);
    expect(f.store.rows[0]!.card.skillBatch!.resumed).toBe(true);
  });

  it("resumes an existing single-skill card with the same verification contract", async () => {
    const f = fixture();
    const botId = f.from.id;
    f.store.appendMessage(THREAD, {
      role: "bot", kind: "options", from: { botId, name: f.from.name, color: f.from.color },
      card: {
        title: "Enable one?", subtitle: "", options: [], requestId: "single-one", answered: "allow",
        skillRequest: { version: 1, requestId: "single-one", botId, threadId: THREAD, stagedId: "stage-one", action: "create", name: "single-one", gist: "", warnings: [], createdAt: 1 },
      },
    });
    expect(f.host.resumeRequest(THREAD, "single-one")).toBe(true);
    expect(f.answers[0]).toContain("without repeating this write");
    expect(f.answers[0]).toContain("matches the approved content");
    expect(f.store.rows[0]!.card.skillRequest!.resumed).toBe(true);
    expect(f.host.resumeRequest(THREAD, "single-one")).toBe(false);
    expect(f.answers).toHaveLength(1);
  });

  it("continues after card persistence fails and replays installed items without duplicating them", async () => {
    const f = fixture();
    const row = await propose(f, ["receipt-one", "receipt-two"]);
    const ids = row.card.skillBatch!.items.map((item) => item.stagedId);
    const patch = vi.spyOn(f.store, "patchMessage").mockImplementation(() => { throw new Error("card persistence failed"); });
    const pending = f.host.resolve(decision(row, Object.fromEntries(ids.map((id) => [id, "allow"]))), row, row.card);
    expect(pending).toMatchObject({ claimed: true, outcome: "allowed-once", settlementPending: true });
    expect(pending).not.toHaveProperty("status");
    expect(listSkills(f.from.id).map((skill) => skill.name).sort()).toEqual(["receipt-one", "receipt-two"]);
    const installed = listSkills(f.from.id);
    patch.mockRestore();

    const current = f.store.rows[0]!;
    const replayed = f.host.resolve(decision(current, Object.fromEntries(ids.map((id) => [id, "allow"]))), current, current.card);
    expect(replayed).toMatchObject({ claimed: true, outcome: "allowed-once" });
    expect(replayed).not.toHaveProperty("settlementPending");
    expect(f.store.rows[0]!.card.skillBatch!.items.map((item) => item.status)).toEqual(["applied", "applied"]);
    expect(listSkills(f.from.id)).toEqual(installed);
    expect(listStagedSkillWrites(f.from.id)).toEqual([]);
  });

  it("releases the pending stages when Stop closes the card", async () => {
    const f = fixture();
    const row = await propose(f, ["stop-one", "stop-two"]);
    const batch = row.card.skillBatch!;
    expect(listStagedSkillWrites(batch.botId)).toHaveLength(2);
    // What Stop leaves behind: the card is closed and nothing can answer it any more.
    const closed = { ...row, card: { ...row.card, answered: "unavailable" as const, dismissed: true } };
    f.store.rows[0] = closed;
    f.host.releaseStoppedBatch(THREAD, closed, closed.card);

    expect(listStagedSkillWrites(batch.botId)).toEqual([]);
    expect(f.store.rows[0]!.card.skillBatch!.items.map((item) => item.status)).toEqual(["rejected", "rejected"]);
    expect(f.store.rows[0]!.card).toMatchObject({ answered: "unavailable", dismissed: true });
    // Nothing is left to release, so a second pass changes nothing.
    f.host.releaseStoppedBatch(THREAD, closed, f.store.rows[0]!.card);
    expect(f.store.rows[0]!.card.skillBatch!.items.map((item) => item.status)).toEqual(["rejected", "rejected"]);
  });
});
