import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DecisionRow } from "./decision-log.ts";
import { changeEmptySection, ensureSections } from "./section-context.ts";
import { TeamMemory } from "./team-memory.ts";
import { createTeamMemoryRequests } from "./team-memory-requests.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import type { OptionCardData } from "../shared/wire.ts";

type Row = { id: string; card?: OptionCardData; from?: { botId: string } };

let dir: string;
let memory: TeamMemory;
let rows: Row[];
let decisions: Array<Omit<DecisionRow, "at">>;
let requests: ReturnType<typeof createTeamMemoryRequests>;
let failAppend: boolean;
let reviews: boolean;
const scout = { id: "b1", name: "Scout", color: "#000", section: "" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-team-memory-requests-"));
  memory = new TeamMemory(join(dir, "team-memory.json"));
  rows = [];
  decisions = [];
  failAppend = false;
  reviews = false;
  requests = createTeamMemoryRequests({
    teamMemory: memory,
    store: {
      messagesFor: () => rows,
      appendMessage: (_threadId, message) => {
        if (failAppend) throw new Error("disk full");
        const row = { id: `m${rows.length + 1}`, card: message.card, ...(message.from ? { from: { botId: message.from.botId } } : {}) };
        rows.push(row);
        return row;
      },
      patchMessage: (_threadId, messageId, patch) => {
        rows = rows.map((row) => (row.id === messageId ? { ...row, card: patch.card } : row));
      },
      bot: (id) => (id === scout.id ? scout : null),
      botByThread: () => scout,
    },
    sectionKey: (section) => section ?? "",
    reviewsNotes: () => reviews,
    language: () => undefined,
    decide: (row) => decisions.push(row),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTempDir(dir);
});

const accepted = () => memory.list("").filter((entry) => entry.status === "accepted").map((entry) => entry.name);
const card = (requestId: string) => rows.find((row) => row.card?.requestId === requestId)!.card!;

function save(name: string, detail: string) {
  const saved = requests.submit(scout, "t1", false, { kind: "term", name, detail }, "level");
  expect(saved.status).toBe(201);
  return saved;
}

describe("a team that reviews bot notes", () => {
  it("holds a bot's note for the person even when the conversation would apply it", () => {
    reviews = true;
    const saved = requests.submit(scout, "t1", false, { kind: "term", name: "OKR", detail: "The quarter's goals." }, "full-access");
    expect(saved).toMatchObject({ status: 201, body: { status: "proposed", state: "pending" } });
    expect(accepted()).toEqual([]);
    const requestId = String(saved.body.requestId);
    expect(card(requestId)).toMatchObject({ title: "Remember this for the team?", options: ["Remember", "Skip"] });
    expect(card(requestId).answered).toBeUndefined();
    expect(decisions.at(-1)).toMatchObject({ requestId, decision: "card-shown", source: "team-memory" });
  });

  it("holds a bot's forget request too", () => {
    save("OKR", "The quarter's goals.");
    reviews = true;
    const forgotten = requests.forget(scout, "t1", false, { kind: "term", name: "OKR" }, "Saved in the wrong team.", "level");
    expect(forgotten).toMatchObject({ status: 201, body: { status: "proposed" } });
    expect(accepted()).toEqual(["OKR"]);
    expect(card(String(forgotten.body.requestId)).answered).toBeUndefined();
  });
});

describe("a note answered somewhere else", () => {
  const held = () => {
    reviews = true;
    return String(requests.submit(scout, "t1", false, { kind: "term", name: "OKR", detail: "The quarter's goals." }, "level").body.requestId);
  };
  const entryOf = (id: string) => memory.list("").find((entry) => entry.id === id)!;

  it("closes its card when the person accepts or dismisses it in the department memory", () => {
    const kept = held();
    const entry = entryOf(kept);
    memory.resolve("", kept, "accept");
    requests.settle(entry, "allow");
    expect(card(kept).answered).toBe("allow");
  });

  it("closes the card instead of answering 'allowed' over it when the note is already shared", () => {
    const id = held();
    memory.resolve("", id, "accept");
    expect(requests.resolve("t1", id, "deny")).toMatchObject({ outcome: "allowed-once", alreadySettled: true });
    expect(card(id).answered).toBe("allow");
  });
});

it("removes the note when a held forget is allowed after the team was renamed", () => {
  ensureSections(["Dev"]);
  const dev = { ...scout, section: "Dev" };
  requests.submit(dev, "t1", false, { kind: "term", name: "OKR", detail: "The quarter's goals." }, "level");
  reviews = true;
  const forgotten = requests.forget(dev, "t1", false, { kind: "term", name: "OKR" }, "Wrong team.", "level");
  changeEmptySection("Dev", "Engineering");
  expect(requests.resolve("t1", String(forgotten.body.requestId), "allow")).toMatchObject({ outcome: "allowed-once" });
  expect(memory.list("Engineering").filter((entry) => entry.status === "accepted")).toEqual([]);
});

describe("forget", () => {
  it("removes the entry at once with an Undo that brings it back", () => {
    save("OKR", "The quarter's goals.");
    const forgotten = requests.forget(scout, "t1", false, { kind: "term", name: "okr" }, "Saved in the wrong team.", "level");
    expect(forgotten).toMatchObject({ status: 201, body: { status: "applied", state: "applied" } });
    expect(accepted()).toEqual([]);
    const requestId = String(forgotten.body.requestId);
    expect(card(requestId)).toMatchObject({
      title: "Forgotten for the team", subtitle: "Term: OKR — The quarter's goals. · Why: Saved in the wrong team.",
      answered: "allow", autoApplied: true, options: [], tool: "propose_team_memory", teamMemoryRequest: { forget: true },
    });
    expect(decisions.at(-1)).toMatchObject({ requestId, decision: "auto-approved", source: "level" });
    expect(requests.undo("t1", requestId)).toEqual({ claimed: true, state: "undone" });
    expect(accepted()).toEqual(["OKR"]);
    expect(card(requestId).undone).toBe(true);
    expect(requests.undo("t1", requestId)).toEqual({ claimed: true, state: "already_undone" });
  });

  it("waits for the owner's card when the change may not apply on its own, and Keep changes nothing", () => {
    save("OKR", "The quarter's goals.");
    const kept = requests.forget(scout, "t1", false, { kind: "term", name: "OKR" }, "", null);
    expect(kept.body).toMatchObject({ status: "proposed", state: "pending" });
    const keptId = String(kept.body.requestId);
    expect(card(keptId)).toMatchObject({ title: "Forget this for the team?", subtitle: "Term: OKR — The quarter's goals.", options: ["Forget", "Keep"] });
    expect(card(keptId).autoApplied).toBeUndefined();
    expect(accepted()).toEqual(["OKR"]);
    expect(requests.resolve("t1", keptId, "deny")).toEqual({ ok: true, outcome: "rejected" });
    expect(accepted()).toEqual(["OKR"]);

    const removed = requests.forget(scout, "t1", false, { kind: "term", name: "OKR" }, "", null);
    const removedId = String(removed.body.requestId);
    expect(requests.resolve("t1", removedId, "allow")).toEqual({ ok: true, outcome: "allowed-once" });
    expect(accepted()).toEqual([]);
    expect(card(removedId).answered).toBe("allow");
    expect(requests.resolve("t1", removedId, "allow")).toEqual({ ok: true, outcome: "allowed-once", alreadySettled: true });
    expect(decisions.filter((row) => row.source === "user").map((row) => row.decision)).toEqual(["user-denied", "user-approved"]);
  });

  it("does not remove an entry that changed after the owner's card was shown", () => {
    save("OKR", "first");
    const pending = requests.forget(scout, "t1", false, { kind: "term", name: "OKR" }, "", null);
    save("OKR", "second");
    expect(requests.resolve("t1", String(pending.body.requestId), "allow")).toEqual({ ok: true, outcome: "unavailable" });
    expect(memory.list("").map((entry) => entry.detail)).toEqual(["second"]);
  });

  it("puts the entry back when the Undo card cannot be written, so a retry still finds it", () => {
    save("OKR", "The quarter's goals.");
    const before = memory.list("");
    failAppend = true;
    expect(() => requests.forget(scout, "t1", false, { kind: "term", name: "OKR" }, "", "level")).toThrow("disk full");
    expect(memory.list("")).toEqual(before);
    expect(decisions.filter((row) => row.decision === "auto-approved")).toHaveLength(1);
    failAppend = false;
    expect(requests.forget(scout, "t1", false, { kind: "term", name: "OKR" }, "", "level")).toMatchObject({ status: 201, body: { status: "applied" } });
    expect(accepted()).toEqual([]);
  });

  it("keeps the append error when the put-back fails too, and logs the entry id", () => {
    save("OKR", "The quarter's goals.");
    const id = memory.list("")[0]!.id;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(memory, "undoRemove").mockImplementation(() => { throw new Error("save failed"); });
    failAppend = true;
    expect(() => requests.forget(scout, "t1", false, { kind: "term", name: "OKR" }, "", "level")).toThrow("disk full");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(id), expect.objectContaining({ message: "save failed" }));
  });

  it("removes nothing when no accepted entry matches, and says how to find one", () => {
    save("OKR", "The quarter's goals.");
    const missing = requests.forget(scout, "t1", false, { key: "term:kpi" }, "", "level");
    expect(missing.status).toBe(404);
    expect(String(missing.body.error)).toContain('No accepted team memory entry has the key "term:kpi", so nothing was removed. Find it with session_search scope=team');
    expect(String(missing.body.error)).toContain('{"action":"forget","kind":"term","name":"OKR","detail":"Saved in the wrong team."}');
    expect(requests.forget({ ...scout, section: "Other team" }, "t1", false, { kind: "term", name: "OKR" }, "", "level").status).toBe(404);
    expect(accepted()).toEqual(["OKR"]);
  });
});
