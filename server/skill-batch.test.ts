import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import { makeSkillBatch, resolveSkillBatch, resumeAuthorizedSkillBatch, skillBatchSummary, stageSkillBatch } from "./skill-batch.ts";
import { listStagedSkillWrites, stageSkillWrite } from "./skills.ts";
import type { applyStagedSkillWrite, StagedSkillWrite } from "./skills.ts";
import type { SkillBatchCardData } from "../shared/skill-request.ts";

vi.mock("./skills.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skills.ts")>();
  return { ...actual, stageSkillWrite: vi.fn(actual.stageSkillWrite) };
});

function staged(id: string, action: "create" | "update" = "create"): StagedSkillWrite {
  return {
    id,
    action,
    name: `skill-${id}`,
    gist: `Review ${id}`,
    source: "learn:conversation",
    files: [{ path: "SKILL.md", content: `---\nname: skill-${id}\ndescription: Reviews ${id}.\n---\n\n# ${id}\n` }],
    sha256: "",
    warnings: [],
    skippedFiles: [],
    createdAt: new Date(0).toISOString(),
  };
}

function fixture() {
  const first = staged("one"), second = staged("two");
  const batch = makeSkillBatch("bot", "thread", [first, second]);
  for (const item of batch.items) {
    item.sha256 = createHash("sha256").update(item.preview!).digest("hex");
  }
  const apply = vi.fn(() => ({ name: "applied" }) as never);
  const reject = vi.fn(() => ({ rejected: true }) as const);
  const hashes = Object.fromEntries(batch.items.map((item) => [item.stagedId, item.sha256!]));
  return { batch, apply, reject, hashes };
}

describe("learned skill batches", () => {
  it("reports every mixed outcome by name, including the individual error", () => {
    const batch = makeSkillBatch("bot", "thread", [staged("one"), staged("two"), staged("three")]);
    batch.items[0]!.status = "applied";
    batch.items[1]!.status = "rejected";
    batch.items[2]!.status = "failed";
    batch.items[2]!.error = "disk full";
    const summary = skillBatchSummary(batch).text;
    expect(summary).toContain("1 applied, 1 rejected, 1 failed, 0 pending");
    expect(summary).toContain("- skill-one: applied");
    expect(summary).toContain("- skill-two: rejected");
    expect(summary).toContain("- skill-three: failed — disk full");
  });

  it("requires every approved item's reviewed hash before writing anything", () => {
    const { batch, apply, reject, hashes } = fixture();
    const result = resolveSkillBatch(batch, {
      behavior: "allow",
      reviewedSha256ByStage: { [batch.items[0]!.stagedId]: hashes[batch.items[0]!.stagedId]! },
    }, { apply, reject });
    expect(result).toMatchObject({ status: 409 });
    expect(apply).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });

  it("refuses a preview that no longer matches its approved hash before writing", () => {
    const { batch, apply, reject, hashes } = fixture();
    batch.items[0]!.preview += "\nUnreviewed instruction.";
    const result = resolveSkillBatch(batch, { behavior: "allow", reviewedSha256ByStage: hashes }, { apply, reject });
    expect(result).toMatchObject({ status: 422 });
    expect(apply).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });

  it("keeps unselected items pending and resumes only after every item has an outcome", () => {
    const { batch, apply, reject, hashes } = fixture();
    const committed: SkillBatchCardData[] = [];
    const first = resolveSkillBatch(batch, {
      behavior: "allow",
      decisions: { [batch.items[0]!.stagedId]: "allow" },
      reviewedSha256ByStage: hashes,
    }, { apply, reject, commit: (value) => committed.push(structuredClone(value)) });
    if ("error" in first) throw new Error(first.error);
    expect(first.complete).toBe(false);
    expect(first.batch.items.map((item) => item.status)).toEqual(["applied", "pending"]);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(committed.map((value) => value.items.map((item) => item.status))).toEqual([["pending", "pending"], ["applied", "pending"]]);
    expect(committed[0]!.items.map((item) => item.decision)).toEqual(["allow", undefined]);

    const recovered = structuredClone(committed.at(-1)!);
    const second = resolveSkillBatch(recovered, {
      behavior: "allow",
      decisions: { [recovered.items[1]!.stagedId]: "deny" },
      reviewedSha256ByStage: hashes,
    }, { apply, reject });
    if ("error" in second) throw new Error(second.error);
    expect(second.complete).toBe(true);
    expect(second.batch.items.map((item) => item.status)).toEqual(["applied", "rejected"]);
    expect(skillBatchSummary(second.batch)).toMatchObject({ outcome: "allowed-once" });
    expect(reject).toHaveBeenCalledTimes(1);
  });

  it("persists an applied item inside the staged write callback before continuing", () => {
    const { batch, reject, hashes } = fixture();
    const committed: SkillBatchCardData[] = [];
    const apply = vi.fn((_botId: string, _id: string, options: NonNullable<Parameters<typeof applyStagedSkillWrite>[2]>) => {
      options.onApplied?.({ name: "applied" } as never);
      return { name: "applied" } as never;
    });
    const result = resolveSkillBatch(batch, { behavior: "allow", reviewedSha256ByStage: hashes }, {
      apply, reject, commit: (value) => committed.push(structuredClone(value)),
    });
    if ("error" in result) throw new Error(result.error);
    expect(committed.map((value) => value.items.map((item) => item.status))).toEqual([
      ["pending", "pending"], ["applied", "pending"], ["applied", "applied"],
    ]);
    expect(committed[0]!.items.every((item) => item.decision === "allow")).toBe(true);
    expect(result.batch.decisionVersion).toBe(1);
  });

  it("continues the authorized items after a restart without asking again", () => {
    const { batch, apply, reject, hashes } = fixture();
    const committed: SkillBatchCardData[] = [];
    const first = resolveSkillBatch(batch, { behavior: "allow", reviewedSha256ByStage: hashes }, { apply, reject, commit: (value) => committed.push(structuredClone(value)) });
    if ("error" in first) throw new Error(first.error);
    // What a restart finds when the process exited after the first write: the second decision is already on the card.
    const interrupted = structuredClone(committed[1]!);
    expect(interrupted.items.map((item) => item.status)).toEqual(["applied", "pending"]);
    expect(interrupted.items.map((item) => item.decision)).toEqual(["allow", "allow"]);
    const resumed = resumeAuthorizedSkillBatch(interrupted, { apply, reject });
    expect(resumed.complete).toBe(true);
    expect(resumed.batch.items.map((item) => item.status)).toEqual(["applied", "applied"]);
    expect(apply).toHaveBeenCalledTimes(3);
  });

  it("fails an authorized item that can no longer be applied and keeps the rest", () => {
    const { batch, reject, hashes } = fixture();
    const committed: SkillBatchCardData[] = [];
    const apply = vi.fn((_botId: string, id: string) => id === batch.items[1]!.stagedId ? { error: "no such staged skill" } : ({ name: "ok" } as never));
    const first = resolveSkillBatch(batch, { behavior: "allow", reviewedSha256ByStage: hashes }, { apply, reject, commit: (value) => committed.push(structuredClone(value)) });
    if ("error" in first) throw new Error(first.error);
    const resumed = resumeAuthorizedSkillBatch(structuredClone(committed[1]!), { apply, reject });
    expect(resumed.complete).toBe(true);
    expect(resumed.batch.items.map((item) => item.status)).toEqual(["applied", "failed"]);
    expect(resumed.batch.items[1]!.error).toBe("no such staged skill");
    expect(reject).toHaveBeenLastCalledWith("bot", batch.items[1]!.stagedId);
  });

  it("leaves a batch nobody decided on alone", () => {
    const { batch, apply, reject } = fixture();
    const resumed = resumeAuthorizedSkillBatch(batch, { apply, reject });
    expect(resumed.complete).toBe(false);
    expect(resumed.batch).toBe(batch);
    expect(apply).not.toHaveBeenCalled();
  });

  it("allows old or missing staged records to be denied without an approval hash", () => {
    const { batch, apply } = fixture();
    for (const item of batch.items) { item.preview = undefined; item.sha256 = undefined; }
    const reject = vi.fn((_: string, id: string) => id === batch.items[0]!.stagedId ? { error: "no such staged skill" } : { rejected: true } as const);
    const result = resolveSkillBatch(batch, { behavior: "deny" }, { apply, reject });
    if ("error" in result) throw new Error(result.error);
    expect(result.batch.items.map((item) => item.status)).toEqual(["rejected", "rejected"]);
    expect(apply).not.toHaveBeenCalled();
  });

  it("does not let an unselected broken preview block another item's decision", () => {
    const { batch, apply, reject, hashes } = fixture();
    batch.items[1]!.preview = "changed";
    const result = resolveSkillBatch(batch, {
      behavior: "allow",
      decisions: { [batch.items[0]!.stagedId]: "allow" },
      reviewedSha256ByStage: hashes,
    }, { apply, reject });
    if ("error" in result) throw new Error(result.error);
    expect(result.batch.items.map((item) => item.status)).toEqual(["applied", "pending"]);
  });

  it("continues after an application failure and never retries a settled item", () => {
    const { batch, reject, hashes } = fixture();
    const apply = vi.fn((_botId: string, id: string) => id === batch.items[0]!.stagedId ? { error: "disk full" } : ({ name: "ok" } as never));
    const result = resolveSkillBatch(batch, { behavior: "allow", reviewedSha256ByStage: hashes }, { apply, reject });
    if ("error" in result) throw new Error(result.error);
    expect(result.complete).toBe(true);
    expect(result.batch.items.map((item) => item.status)).toEqual(["failed", "applied"]);
    expect(apply).toHaveBeenCalledTimes(2);
    const again = resolveSkillBatch(result.batch, { behavior: "allow", reviewedSha256ByStage: hashes }, { apply, reject });
    if ("error" in again) throw new Error(again.error);
    expect(again.batch).toBe(result.batch);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("rejects a batch that would widen into all bots or teammates", async () => {
    const applyDirect = vi.fn();
    const result = await stageSkillBatch({
      botId: "bot",
      threadId: "thread",
      value: { all_bots: true, skills: [] },
      direct: "level",
      prepare: async (item) => item,
      editable: () => false,
      applyDirect,
      appendCard: () => { throw new Error("must not stage"); },
    });
    expect(result.status).toBe(400);
    expect(applyDirect).not.toHaveBeenCalled();
  });

  it("continues direct application after one item fails", async () => {
    const botId = `direct-${Math.random().toString(36).slice(2, 10)}`;
    const applyDirect = vi.fn((entry: { name: string }) => entry.name === "direct-two" ? { error: "disk full" } : { name: entry.name });
    const result = await stageSkillBatch({
      botId,
      threadId: "thread",
      value: ["direct-one", "direct-two", "direct-three"].map((name) => ({ action: "create", skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n`, source: "conversation" })),
      direct: "level",
      prepare: async (item) => item,
      editable: () => false,
      applyDirect,
      appendCard: () => { throw new Error("must not stage a card"); },
    });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ state: "partial", results: [{ status: "applied" }, { status: "failed", error: "disk full" }, { status: "applied" }] });
    expect(applyDirect).toHaveBeenCalledTimes(3);
  });

  it("reports a direct apply that installed but could not settle", async () => {
    const botId = `direct-settlement-${Math.random().toString(36).slice(2, 10)}`;
    const result = await stageSkillBatch({
      botId,
      threadId: "thread",
      value: ["settle-one", "settle-two"].map((name) => ({ action: "create", skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n`, source: "conversation" })),
      direct: "level",
      prepare: async (item) => item,
      editable: () => false,
      applyDirect: (entry) => ({ name: entry.name, settlementPending: true, message: "installed; receipt pending" }),
      appendCard: () => { throw new Error("must not stage a card"); },
    });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ state: "applied", settlementPending: true, message: "installed; receipt pending" });
  });

  it("turns a thrown direct apply into that item's failure and keeps the rest", async () => {
    const botId = `direct-throw-${Math.random().toString(36).slice(2, 10)}`;
    const result = await stageSkillBatch({
      botId,
      threadId: "thread",
      value: ["throw-one", "throw-two"].map((name) => ({ action: "create", skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n`, source: "conversation" })),
      direct: "level",
      prepare: async (item) => item,
      editable: () => false,
      applyDirect: (entry) => entry.name === "throw-one" ? (() => { throw new Error("manifest unavailable"); })() : { name: entry.name },
      appendCard: () => { throw new Error("must not stage a card"); },
    });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ state: "partial", results: [{ status: "failed", error: "manifest unavailable" }, { status: "applied" }] });
  });

  it("leaves the rest for review when the thread stops applying directly", async () => {
    const botId = `direct-defer-${Math.random().toString(36).slice(2, 10)}`;
    const appendCard = vi.fn(() => ({ requestId: "batch", summary: "Apply 2 skills?" }));
    const result = await stageSkillBatch({
      botId,
      threadId: "thread",
      value: ["defer-one", "defer-two", "defer-three"].map((name) => ({ action: "create", skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n`, source: "conversation" })),
      direct: "level",
      prepare: async (item) => item,
      editable: () => false,
      applyDirect: (entry) => entry.name === "defer-one" ? { name: entry.name } : { deferred: true },
      appendCard,
    });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ state: "pending", results: [{ name: "defer-one", status: "applied" }], items: [{ status: "pending" }, { status: "pending" }] });
    expect(appendCard).toHaveBeenCalledTimes(1);
  });

  it("keeps the applied outcomes when the review card for the rest cannot be saved", async () => {
    const botId = `defer-card-${Math.random().toString(36).slice(2, 10)}`;
    const result = await stageSkillBatch({
      botId,
      threadId: "thread",
      value: ["card-one", "card-two"].map((name) => ({ action: "create", skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n`, source: "conversation" })),
      direct: "level",
      prepare: async (item) => item,
      editable: () => false,
      applyDirect: (entry) => entry.name === "card-one" ? { name: entry.name } : { deferred: true },
      appendCard: () => { throw new Error("card store unavailable"); },
    });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({
      state: "partial",
      results: [{ name: "card-one", status: "applied" }, { name: "card-two", status: "failed", error: expect.stringContaining("could not be sent for review") }],
    });
    // The applied item keeps its stage; the one that never reached review is released.
    expect(listStagedSkillWrites(botId).map((entry) => entry.name)).toEqual(["card-one"]);
  });

  it("releases the stages already written when staging throws", async () => {
    const botId = `stage-throw-${Math.random().toString(36).slice(2, 10)}`;
    const staging = vi.mocked(stageSkillWrite);
    const real = staging.getMockImplementation()!;
    staging.mockImplementationOnce(real).mockImplementationOnce(() => { throw new Error("staging directory unavailable"); });
    const result = await stageSkillBatch({
      botId,
      threadId: "thread",
      value: ["stage-one", "stage-two"].map((name) => ({ action: "create", skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n`, source: "conversation" })),
      direct: null,
      prepare: async (item) => item,
      editable: () => false,
      applyDirect: () => { throw new Error("not direct"); },
      appendCard: () => { throw new Error("must not stage a card"); },
    });
    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ error: "staging directory unavailable" });
    expect(listStagedSkillWrites(botId)).toEqual([]);
  });
});
