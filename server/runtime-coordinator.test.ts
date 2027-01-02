import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import type { BeginTurnRequest, ComposedTurn, CoordinatorHost, HandoffLimit, HandoffOpener, HandoffOptions, HandoffView, HostTurnResult } from "./coordinator.ts";
import type { RoomAddress } from "./coordinator.ts";
import { jobView } from "./job-view.ts";
import { needsInputQuestion, RuntimeCoordinator, view } from "./runtime-coordinator.ts";
import { ENVELOPE_MARK } from "./runtime/envelope.ts";
import { TURN_CUT, type Assignment, type Level, type Limits } from "./runtime/types.ts";
import { createHandedClose, type HandedCloseDeps, STOP_GRACE_MS, SYSTEM_STOP } from "./host/finished-work.ts";
import { cardsToStop } from "./host/resumable-cards.ts";
import type { Message, TaskRecord } from "./store.ts";
import { createLocalReplyCheck, createReplyCheck } from "./host/reply-check.ts";
import { createDecider } from "./decider/index.ts";
import { decideReply } from "./host/resume-request.ts";
import { toolDetailPreview } from "./tool-summary.ts";
import { toolResult } from "./tool-result-receipt.ts";
import { taskCheck, settleTask } from "./harness/task-outcome.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Outcome = HostTurnResult;
type Script = (node: HandoffView, text: string) => Outcome | "hold" | undefined;

interface Host extends CoordinatorHost {
  runs: Array<{ node: HandoffView; resumed: boolean; text: string; signal: AbortSignal; composed: ComposedTurn }>;
  parks: Array<{ node: HandoffView; question: string }>;
  reports: Array<{ child: HandoffView; parent?: HandoffView }>;
  changes: Array<{ groups: string[]; threads: string[] }>;
  validates: Array<{ node: HandoffView; parent?: HandoffView }>;
  held: Map<string, (outcome: Outcome) => void>;
  script: Script;
  busyAnswer: (node: HandoffView) => boolean;
  validateAnswer: string | undefined;
  levels: Record<string, { level: Level; driverKind?: string }>;
  chiefs: Set<string>;
  statusAsks?: string[];
  statusAskers?: string[];
  release(id: string, outcome: Outcome): Promise<void>;
}

function fakeHost(script: Script = () => undefined): Host {
  const host: Host = {
    runs: [], parks: [], reports: [], changes: [], validates: [], held: new Map(), script,
    busyAnswer: () => false, validateAnswer: undefined, levels: {}, chiefs: new Set(),
    validate(node, parent) { host.validates.push({ node, ...(parent ? { parent } : {}) }); return host.validateAnswer; },
    busy: node => host.busyAnswer(node),
    run(node, resumed, signal, composed) {
      const text = composed?.text ?? "";
      host.runs.push({ node, resumed, text, signal, composed });
      const outcome = host.script(node, text);
      if (outcome !== "hold") return Promise.resolve(outcome ?? { ok: true, text: `${node.botId} done` });
      // Like the real host: a stop resolves the turn with its own words.
      return new Promise<Outcome>(resolve => {
        const abort = () => { host.held.delete(node.id); resolve({ ok: false, text: "Coordinated work was stopped" }); };
        signal.addEventListener("abort", abort, { once: true });
        host.held.set(node.id, result => { signal.removeEventListener("abort", abort); resolve(result); });
      });
    },
    park(node, question) { host.parks.push({ node, question }); },
    report(child, parent) { host.reports.push({ child, ...(parent ? { parent } : {}) }); },
    changed(groups, threads) { host.changes.push({ groups: [...groups].sort(), threads: [...threads].sort() }); },
    names: (node, parent) => ({ requester: parent?.botId ?? "Milind", assignee: node.botId, person: "Milind" }),
    levelOf: target => host.levels[target.botId] ?? { level: "ask" },
    chiefOf: address => host.chiefs.has(address.threadId),
    async release(id, outcome) {
      const resolve = host.held.get(id);
      if (!resolve) throw new Error(`no held turn ${id}`);
      host.held.delete(id);
      resolve(outcome);
      await flush();
    },
  };
  return host;
}

interface World { host: Host; coordinator: RuntimeCoordinator; logs: string[] }
function world(script?: Script, runtimeLimits: Partial<Limits> = {}, dataDir = ":memory:", handoffLimit?: HandoffLimit): World {
  const host = fakeHost(script);
  const logs: string[] = [];
  const coordinator = new RuntimeCoordinator({ dataDir, host, runtimeLimits, log: line => logs.push(line), ...(handoffLimit ? { handoffLimit } : {}) });
  return { host, coordinator, logs };
}

const chief: RoomAddress = { botId: "chief", threadId: "chief-chat" };
const builder: RoomAddress = { botId: "builder", threadId: "builder-work" };
const tester: RoomAddress = { botId: "tester", threadId: "tester-work" };
const inRoom = (botId: string, groupId = "g1", threadId = "room-1"): RoomAddress => ({ groupId, threadId, botId });
const userOrigin = { kind: "user" as const, request: "Ship the CSV export" };
const hold: Script = (node) => node.botId === "builder" ? "hold" : undefined;

/** Like the host, begin each turn's root before it can hand work on, once per generation. */
const begun = (w: World, source: RoomAddress, generation: string, sourceText = "Ship the CSV export", over: Partial<BeginTurnRequest> = {}) => {
  if (w.coordinator.has(generation)) return;
  w.coordinator.beginTurn({ id: generation, address: source, brief: sourceText, level: w.host.levelOf(source).level, origin: userOrigin, ...over });
};

const send = (w: World, source: RoomAddress, generation: string, parentId: string | undefined, target: RoomAddress, text: string,
  opts: { rework?: boolean; batchKey?: string; fanOut?: string; sourceText?: string; thread?: "new"; otherChoice?: (threadId: string) => boolean } = {}) => {
  if (!parentId) begun(w, source, generation, opts.sourceText);
  return w.coordinator.enqueue(source, generation, parentId, target, text, { rework: opts.rework ?? false,
    requestBatchKey: opts.batchKey, ...(opts.thread ? { thread: opts.thread } : {}), ...(opts.fanOut ? { fanOut: opts.fanOut } : {}),
    ...(opts.otherChoice ? { otherChoice: opts.otherChoice } : {}) });
};

const ended = (w: World, generation: string, ok = true) =>
  w.coordinator.endTurn(generation, { ok, text: ok ? "" : "The originating turn ended before its teammates returned." });

describe("checking an unfinished direct reply", () => {
  function setup(dataDir = ":memory:", now = Date.now, native = false) {
    const source: Message = { id: "request", role: "user", kind: "text", at: 1, text: "How much is 31 plus 48?", requestPending: true };
    const path = [source], host = fakeHost();
    let check = native ? taskCheck("chief", chief.threadId, source.id, source.text!, undefined, true) : undefined;
    const write = vi.fn(async (prompt: string): Promise<string> => prompt.startsWith("Audit") ? "PASS" : "CONTINUE");
    host.replyCheck = createReplyCheck({ snapshot: () => ({ path, scope: "original", check }), text: (_, prompt) => write(prompt),
      settle: () => { source.requestPending = false; return true; } });
    const open = () => new RuntimeCoordinator({ host, dataDir, now }), runtime = open();
    runtime.beginTurn({ id: "root", address: chief, level: "ask", brief: source.text!, origin: { kind: "user", request: source.text! }, sourceMessageId: source.id });
    const reply = (text = "Let me calculate.", turnId = "first"): HostTurnResult => {
      path.push({ role: "bot", kind: "text", text, at: 2, turnId, requestMessageId: source.id, id: turnId, turnTerminal: true, turnSucceeded: true });
      return { ok: true, text };
    };
    const record = (turnId: string, input = "original", name = "lookup", status = "verified") => {
      const output = { exitCode: 0, output: status === "verified" ? 79 : { status, padding: "x".repeat(7000) } };
      path.push({ id: turnId + name, turnId, requestMessageId: source.id, role: "bot", kind: "activity", at: 2,
        tool: { name, input, itemId: turnId + name, ok: true, output: toolDetailPreview(output), resultReceipt: toolResult(output) } });
    };
    host.script = () => reply("79", "second");
    return { runtime, host, source, path, write, reply, record, open,
      loseCheck: () => { check = undefined; },
      end: (text?: string, evidence?: HostTurnResult["evidence"]) => runtime.endTurn("root", { ...reply(text), evidence }) };
  }

  it.each(["progress", "diagnosis", "original", "complete", "consult"])("settles the original request after %s", async scenario => {
    const { runtime, host, source, path, write, reply, end } = setup();
    if (scenario === "original") write.mockResolvedValueOnce("DONE");
    if (scenario === "consult") {
      const resume = host.script;
      host.script = (node, text) => node.parentId ? { ok: true, text: "Calculator offline." } : node.checkingReply ? resume(node, text) : reply("Diagnosis only. Not resolved.");
      runtime.enqueue(chief, "root", undefined, builder, "Diagnose the outage", { mode: "consult" });
    }
    end(({ diagnosis: "Diagnosis only. Not resolved.", original: "The calculator timed out. The sum is 79.", complete: "79", consult: "Waiting for diagnosis." } as Record<string, string>)[scenario]);
    for (let step = 0; step < 5; step++) { runtime.tick(); await flush(); }
    expect(runtime.node("root")).toMatchObject({ status: "completed", executions: scenario === "complete" ? 1 : scenario === "consult" ? 3 : 2 });
    expect(path.at(-1)?.requestMessageId).toBe(source.id);
    expect(host.runs.filter(run => run.node.checkingReply)).toHaveLength(["complete", "original"].includes(scenario) ? 0 : 1);
    if (scenario !== "complete") expect(source.requestPending).toBe(false);
    runtime.close();
  });

  it.each(["cancel", "permission", "edited", "newer", "unknown", "sending", "input", "repeat", "reject", "claim", "unproven", "native", "provider", "outward", "files", "raw", "expired", "wrong-answer"])("guards %s without another attempt", async scenario => {
    let now = 1000;
    const { runtime, host, source, path, write, reply, end } = setup(":memory:", () => now);
    if (scenario === "repeat" || scenario === "claim") host.script = () => reply(scenario === "claim" ? "I sent the report." : "Let me calculate.", "second");
    if (scenario === "reject") write.mockResolvedValueOnce("CONTINUE").mockResolvedValueOnce("BLOCK");
    if (scenario === "wrong-answer") { host.script = () => reply("78", "second"); write.mockResolvedValueOnce("CONTINUE").mockResolvedValueOnce("FAIL"); }
    const evidence = ({ outward: { outward: ["sent"] }, files: { filesChanged: ["report.txt"] }, raw: { errors: ["delivery unknown"] } } as Record<string, HostTurnResult["evidence"]>)[scenario];
    end(({ unknown: "Delivery unknown", sending: "Sending", input: "Missing data.", native: '{"verification_error":"missing"}' } as Record<string, string>)[scenario], evidence);
    if (scenario === "unproven") delete path.at(-1)!.turnSucceeded;
    if (scenario === "provider") path.at(-1)!.turnSucceeded = false;
    if (scenario === "expired") now += 600001;
    runtime.tick();
    if (scenario === "cancel") runtime.cancelDirect(chief.threadId);
    if (scenario === "edited") source.text = "Changed request";
    if (scenario === "newer") runtime.beginTurn({ id: "new", address: chief, level: "ask", brief: "Next", origin: userOrigin });
    if (scenario === "permission") host.levels.chief = { level: "full" };
    await flush(); runtime.tick();
    expect(runtime.node("root")?.status).toBe(scenario === "cancel" ? "cancelled" : "failed");
    expect(source.requestPending).toBe(true);
    expect(host.runs.length).toBeLessThanOrEqual(1);
    if (["unknown", "sending", "input"].includes(scenario)) expect(write).not.toHaveBeenCalled();
    runtime.close();
  });

  it.each(["matching", "different-input", "different-tool", "earlier-failure", "pending", "accepted", "unknown", "failed", "done"])("requires matching fresh evidence (%s)", async scenario => {
    const { runtime, host, source, write, end, record, reply } = setup();
    const unresolved = ["pending", "accepted", "unknown"].includes(scenario);
    record("first", "original", "lookup", unresolved ? scenario : "source_unavailable");
    if (scenario === "earlier-failure") record("first", "original", "clock");
    if (scenario === "done") write.mockResolvedValueOnce("DONE");
    host.script = () => {
      record("second", scenario === "different-input" ? "unrelated" : "original", scenario === "different-tool" || scenario === "earlier-failure" ? "clock" : "lookup", scenario === "failed" ? "source_unavailable" : "verified");
      return { ...reply("79", "second"), evidence: { toolCalls: 1, okToolCalls: 1 } };
    };
    end("The lookup finished."); runtime.tick(); await flush();
    expect(runtime.node("root")?.status).toBe(scenario === "matching" ? "completed" : "failed");
    expect(source.requestPending).toBe(scenario !== "matching");
    if (unresolved) expect(write).not.toHaveBeenCalled();
    runtime.close();
  });

  it("keeps unpinned Auto and guest tasks out of followups", () => {
    const { runtime, path, reply } = setup(); reply();
    const root = { ...runtime.node("root"), origin: { kind: "person", source: "chat" }, requester: { kind: "person" }, assignee: { botId: "chief", destination: { threadId: chief.threadId } } } as Assignment;
    const bot = { modelSelection: { instanceId: "codex", model: "fake" }, taskRouting: true }, task = { modelSelection: undefined as typeof bot.modelSelection | undefined, outside: false };
    vi.stubEnv("OMB_FINISH_REQUESTS", "chief");
    try {
      const check = createLocalReplyCheck({ store: { projectBotForTask: () => bot, taskByThread: () => task, activePath: () => path }, registry: { get: () => ({ enabled: true, driverKind: "codex" }) }, owner: () => undefined, allowed: () => true } as unknown as Parameters<typeof createLocalReplyCheck>[0])!;
      expect(check.select(root, "Let me calculate.")).toBeUndefined(); task.modelSelection = bot.modelSelection;
      expect(check.select(root, "Let me calculate.")?.kind).toBe("continue"); task.outside = true;
      expect(check.select(root, "Let me calculate.")).toBeUndefined();
    } finally { vi.unstubAllEnvs(); runtime.close(); }
  });

  it.each(["queued", "dispatched", "aborted", "resuming", "published"])("reconciles %s across restart without replay", async scenario => {
    const directory = mkdtempSync(join(tmpdir(), "reply-restart-"));
    const { runtime, end, host, source, path, open, write } = setup(directory);
    if (scenario === "dispatched") write.mockImplementationOnce(() => new Promise(() => {}));
    if (scenario === "resuming") host.script = () => "hold";
    const abort = vi.fn();
    if (scenario === "aborted") host.replyCheck = createReplyCheck({ snapshot: () => ({ path, scope: "original" }),
      text: (_, prompt, signal) => { void write(prompt); return new Promise((_, reject) => signal.addEventListener("abort", () => { abort(); reject(new Error("Shutdown")); }, { once: true })); }, settle: () => false });
    if (scenario === "published") { const finish = host.replyCheck!.finish; host.replyCheck!.finish = async (...args) => { await finish(...args); return new Promise(() => {}); }; }
    end(); if (scenario !== "queued") { runtime.tick(); await flush(); } runtime.close();
    if (scenario === "aborted") expect(abort).toHaveBeenCalledOnce();
    const next = open();
    try {
      next.tick(); await flush();
      const interrupted = ["dispatched", "aborted", "resuming"].includes(scenario);
      expect(next.node("root")?.status).toBe(interrupted ? "failed" : "completed");
      expect(host.runs).toHaveLength(scenario === "dispatched" || scenario === "aborted" ? 0 : 1);
      expect(source.requestPending).toBe(interrupted);
    } finally { next.close(); await removeTempDir(directory); }
  });

  it.each([false, true].flatMap(wait => [0, 599999, 600001].map(delay => ({ wait, delay }))))("preserves one wait and freshness across restart ($wait, $delay)", async ({ wait, delay }) => {
    const directory = mkdtempSync(join(tmpdir(), "reply-wait-"));
    let now = 1000;
    const { runtime, end, host, source, open, write } = setup(directory, () => now);
    now += 700000; end();
    if (wait) { write.mockResolvedValueOnce("WAIT"); runtime.tick(); await flush(); }
    runtime.close(); now += Math.max(delay, wait ? 15000 : 0);
    const next = open();
    try {
      if (wait && delay === 0) { now--; next.tick(); expect(host.runs).toHaveLength(0); now++; }
      next.tick(); await flush();
      expect(next.node("root")).toMatchObject({ status: delay > 600000 ? "failed" : "completed", executions: wait ? 3 : 2 });
      expect(source.requestPending).toBe(delay > 600000);
      expect(host.runs).toHaveLength(delay > 600000 ? 0 : 1);
      expect(write).toHaveBeenCalledTimes(delay > 600000 ? Number(wait) : 2);
    } finally { next.close(); await removeTempDir(directory); }
  });

  it.each([false, true].flatMap(restart => [false, true].map(valid => ({ restart, valid }))))("keeps native checks after losing the owner ($restart, $valid)", async ({ restart, valid }) => {
    const directory = mkdtempSync(join(tmpdir(), "reply-native-"));
    const { runtime, end, host, source, path, reply, record, open, loseCheck } = setup(directory, Date.now, true);
    end("Let me check."); loseCheck();
    host.script = () => { record("second"); return { ...reply(valid ? '{"sum":79}' : "The sum is 79.", "second"), evidence: { toolCalls: 1, okToolCalls: 1 } }; };
    if (restart) runtime.close();
    const next = restart ? open() : runtime;
    try {
      next.tick(); await flush();
      expect(next.node("root")?.status).toBe(valid ? "completed" : "failed");
      expect(host.runs[0]?.node.replyTaskCheck).toMatchObject({ requestId: source.id, botId: "chief", threadId: chief.threadId, json: true });
      expect(source.requestPending).toBe(!valid); expect(path.at(-1)?.requestMessageId).toBe(source.id);
    } finally { next.close(); await removeTempDir(directory); }
  });

  it.each([false, true])("rechecks a native verification failure rather than a provider failure (%s)", async valid => {
    const { runtime, host, source, path, reply, record } = setup(":memory:", Date.now, true);
    const original = "The answer is 79.";
    path.push({ id: "first", role: "bot", kind: "text", text: original, at: 2, turnId: "first", requestMessageId: source.id });
    host.script = () => { record("second"); return { ...reply(valid ? '{"sum":79}' : '{"verification_error":"missing"}', "second"), evidence: { toolCalls: 1, okToolCalls: 1 } }; };
    runtime.endTurn("root", { ok: true, text: original });
    Object.assign(path.at(-1)!, settleTask(taskCheck("chief", chief.threadId, source.id, source.text!, undefined, true), original, () => path), { turnTerminal: true });
    runtime.tick(); await flush();
    expect(runtime.node("root")?.status).toBe(valid ? "completed" : "failed");
    expect(source.requestPending).toBe(!valid); runtime.close();
  });

  it("uses the native Decisions adapter without leaking the request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ answers: [{ type: "choice", choice: "CONTINUE", probabilities: [{ value: "CONTINUE", probability: 1 }, { value: "WAIT", probability: 0 }] }] }));
    const decider = createDecider({ fetch, config: () => ({ decider: { provider: "custom", enabled: true, customApi: "decisions", customBaseUrl: "https://api.openai.com/v1", customKey: "fixture", customModel: "fixture" } }) });
    expect(await decideReply("progress", "Private request", "Let me check.", new AbortController().signal, async () => "BLOCKED", decider)).toBe("CONTINUE");
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.openai.com/v1/decisions");
    expect(JSON.parse(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).input)).toEqual({ reason: "progress", transient: false, shortReply: true });
  });
});

const base: Assignment = {
  id: "as_1", rootId: "gen-1", parentId: "gen-1", depth: 1,
  origin: { kind: "person", source: "chat", ref: "chief-chat", quote: "Ship the CSV export" },
  requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" },
  assignee: { botId: "builder", destination: { kind: "work_thread", threadId: "builder-work" } },
  mode: "work", reply: "resume", brief: "Build it", status: "queued", level: "ask", levelSource: "own",
  executions: 0, restarts: 0, createdAt: 1_000, lastActivityAt: 2_000, result: "", rework: false, version: 1,
};
const row = (patch: Partial<Assignment>): Assignment => ({ ...base, ...patch });
const roomRow = (patch: Partial<Assignment> = {}): Assignment => row({ assignee: { botId: "builder", destination: { kind: "room_thread", threadId: "room-1", groupId: "g1" } }, ...patch });

describe("view: an Assignment as the legacy node", () => {
  it("projects the plain fields: ids, address, key = bot, text = brief, times, counts", () => {
    expect(view(row({ startedAt: 1_500, executions: 2, restarts: 1, restart: "rerun", result: "half done", reportedAt: 3_000, batchKey: "b1" }))).toEqual({
      id: "as_1", rootId: "gen-1", parentId: "gen-1", threadId: "builder-work", botId: "builder", key: "builder", text: "Build it",
      createdAt: 1_000, status: "queued", result: "half done", reported: true, executions: 2, startedAt: 1_500, lastProgressAt: 2_000,
      kind: "work", origin: { kind: "user", request: "Ship the CSV export" }, restarts: 1, restart: "rerun", requestBatchKey: "b1",
      mode: "work", reply: "resume",
    });
    const plain = view(base);
    expect(plain).toMatchObject({ reported: false, restarts: 0, lastProgressAt: 2_000 });
    for (const absent of ["startedAt", "restart", "requestBatchKey", "groupId"]) expect(absent in plain).toBe(false);
  });

  it("carries the record's mode, reply, outcome, outcome detail and question, each only when set", () => {
    const failed = view(row({ mode: "consult", reply: "poll", status: "failed", outcome: "denied", outcomeDetail: "Peer approval denied" }));
    expect(failed).toMatchObject({ mode: "consult", reply: "poll", status: "failed", outcome: "denied", outcomeDetail: "Peer approval denied" });
    expect("question" in failed).toBe(false);
    const parked = view(row({ mode: "notify", reply: "none", status: "needs_input", question: "Which account?" }));
    expect(parked).toMatchObject({ mode: "notify", reply: "none", status: "waiting", question: "Which account?" });
    for (const absent of ["outcome", "outcomeDetail"]) expect(absent in parked).toBe(false);
    for (const absent of ["outcome", "outcomeDetail", "question"]) expect(absent in view(base)).toBe(false);
  });

  it.each<[string, Partial<Assignment>, HandoffView["status"]]>([
    ["a root's first, host-run turn is the source turn", { id: "gen-1", parentId: undefined, depth: 0, status: "running", executions: 1 }, "source"],
    ["a root's later turn (a resume or rerun the runtime dispatched) runs", { id: "gen-1", parentId: undefined, depth: 0, status: "running", executions: 2 }, "running"],
    ["a running child runs", { status: "running", executions: 1 }, "running"],
    ["needs_input is waiting", { status: "needs_input", question: "Which account?" }, "waiting"],
    ["waiting", { status: "waiting" }, "waiting"],
    ["resume", { status: "resume" }, "resume"],
    ["completed", { status: "completed", outcome: "done" }, "completed"],
    ["failed", { status: "failed", outcome: "stalled" }, "failed"],
    ["cancelled", { status: "cancelled", outcome: "stopped" }, "cancelled"],
  ])("status: %s", (_name, patch, status) => {
    expect(view(row(patch)).status).toBe(status);
  });

  it("is an assignment only for same-room work under a room parent; a root is work", () => {
    const roomParent = roomRow({ id: "gen-1", parentId: undefined, depth: 0, assignee: { botId: "chief", destination: { kind: "room_thread", threadId: "room-1", groupId: "g1" } } });
    expect(view(roomRow(), roomParent).kind).toBe("assignment");
    expect(view(roomRow()).kind).toBe("work");
    expect(view(roomRow(), row({ id: "gen-1", parentId: undefined, depth: 0 })).kind).toBe("work");
    expect(view(roomRow({ assignee: { botId: "builder", destination: { kind: "room_thread", threadId: "room-2", groupId: "g2" } } }), roomParent).kind).toBe("work");
    expect(view(base, roomParent).kind).toBe("work");
    expect(view(roomParent).kind).toBe("work");
    expect(view(roomRow()).groupId).toBe("g1");
  });

  it.each<[string, Assignment["origin"], HandoffView["origin"]]>([
    ["a person's quoted request is the user's", { kind: "person", source: "chat", quote: "Ship it" }, { kind: "user", request: "Ship it" }],
    ["a person without a quote has no origin", { kind: "person", source: "chat" }, undefined],
    ["an empty quote has no origin", { kind: "person", source: "chat", quote: "" }, undefined],
    ["a routine is outside", { kind: "routine", source: "routine" }, { kind: "outside" }],
    ["a webhook is an outside event", { kind: "outside", source: "webhook" }, { kind: "outside", event: true }],
    ["an outside chat line with a quote is still outside", { kind: "outside", source: "chat", quote: "Ship it" }, { kind: "outside" }],
  ])("origin: %s", (_name, origin, expected) => {
    const projected = view(row({ origin }));
    expect(projected.origin).toEqual(expected);
    if (expected === undefined) expect("origin" in projected).toBe(false);
  });
});

describe("needsInputQuestion", () => {
  it("reads a question from the last non-empty line, in any case, and nothing otherwise", () => {
    expect(needsInputQuestion("Did the first half.\nNEEDS INPUT: Which account should I use?\n\n")).toBe("Which account should I use?");
    expect(needsInputQuestion("needs input:   staging or prod?")).toBe("staging or prod?");
    expect(needsInputQuestion("NEEDS INPUT: first line\nsecond line")).toBeUndefined();
    expect(needsInputQuestion("All done. NEEDS INPUT: not at line start")).toBeUndefined();
    expect(needsInputQuestion("NEEDS INPUT:")).toBeUndefined();
    expect(needsInputQuestion("")).toBeUndefined();
    expect(needsInputQuestion("Done.")).toBeUndefined();
  });

  it("reads a NEEDS INPUT line that only says there is nothing to ask, in any language, as no question", () => {
    for (const none of ["无", "无。", "没有", "无需", "none", "None.", "N/A", "nothing", "nil", "-", "なし", "없음", "нет", "ninguna", "aucune", "keine"]) {
      expect(needsInputQuestion(`Imported all 8 guides.\nNEEDS INPUT: ${none}`), none).toBeUndefined();
    }
    expect(needsInputQuestion("Imported all 8 guides.\nNEEDS INPUT: 无\nDefault: 结单")).toBeUndefined();
    expect(needsInputQuestion("Imported all 8 guides.\nNEEDS INPUT: none. Default: keep the plan.")).toBeUndefined();
    expect(needsInputQuestion("NEEDS INPUT: none." + " ".repeat(40_000) + "Default: keep the plan.")).toBeUndefined();
    expect(needsInputQuestion("Imported all 8 guides.\nNEEDS INPUT: none needed.")).toBeUndefined();
    expect(needsInputQuestion("Imported all 8 guides.\nNEEDS INPUT: nothing needed. Default: done.")).toBeUndefined();
    expect(needsInputQuestion("Imported all 8 guides.\nNEEDS INPUT: no input needed.")).toBeUndefined();
    expect(needsInputQuestion("NEEDS INPUT: None of the regions work; which one should I try?")).toBe("None of the regions work; which one should I try?");
    expect(needsInputQuestion("NEEDS INPUT: 无法登录，用哪个账号？")).toBe("无法登录，用哪个账号？");
  });
});

describe("RuntimeCoordinator: the requesting turn and its tree", () => {
  it("creates the root under the generation, runs the child with the envelope, and resumes the root with the child's report", async () => {
    const w = world((node) => node.botId === "builder" ? { ok: true, text: "Built it on branch csv-export." } : undefined);
    w.host.levels.builder = { level: "edits", driverKind: "claudeAgent" };
    w.host.chiefs.add("chief-chat");
    const { node, duplicate } = send(w, chief, "gen-1", undefined, builder, "Build it");
    expect(duplicate).toBe(false);
    expect(node).toMatchObject({ status: "queued", rootId: "gen-1", parentId: "gen-1", botId: "builder", threadId: "builder-work", key: "builder",
      text: "Build it", kind: "work", reported: false, executions: 0, origin: userOrigin });
    expect(w.coordinator.has("gen-1")).toBe(true);
    expect(w.coordinator.node("gen-1")).toMatchObject({ id: "gen-1", rootId: "gen-1", status: "source", botId: "chief", threadId: "chief-chat",
      text: "Ship the CSV export", kind: "work", origin: userOrigin, executions: 1 });
    expect(w.coordinator.children("gen-1").map(c => c.id)).toEqual([node.id]);
    expect(w.coordinator.all().map(n => n.id)).toEqual(["gen-1", node.id]);
    expect(w.host.validates.at(-1)).toMatchObject({ node: { id: node.id, status: "queued" }, parent: { id: "gen-1", status: "source" } });
    expect(w.coordinator.node(node.id)).toBeDefined();
    w.coordinator.tick();
    expect(w.host.runs).toHaveLength(1);
    const first = w.host.runs[0]!;
    expect(first.node).toMatchObject({ id: node.id, status: "running", executions: 1 });
    expect(first.resumed).toBe(false);
    expect(first.text.startsWith(`[From @chief (bot) · assignment ${node.id} for Milind · on their behalf at your level]`)).toBe(true);
    expect(first.text).toContain('Milind asked: "Ship the CSV export".');
    expect(first.text).toContain("Your level for this is Edits:");
    expect(first.text.endsWith("Brief from @chief:\nBuild it")).toBe(true);
    await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", result: "Built it on branch csv-export.", reported: true });
    expect(w.host.reports).toHaveLength(1);
    expect(w.host.reports[0]).toMatchObject({ child: { id: node.id, status: "completed", kind: "work" }, parent: { id: "gen-1", status: "source" } });
    ended(w, "gen-1");
    expect(w.coordinator.node("gen-1")?.status).toBe("waiting");
    w.coordinator.tick();
    expect(w.host.runs).toHaveLength(2);
    const resume = w.host.runs[1]!;
    expect(resume.node).toMatchObject({ id: "gen-1", status: "running", executions: 2 });
    expect(resume.resumed).toBe(true);
    expect(resume.text.startsWith('Your downstream room requests have settled. Review the results against the request: "Ship the CSV export".')).toBe(true);
    expect(resume.text).toContain(`[From @builder (bot) · report on assignment ${node.id}: done · information only]`);
    expect(resume.text).toContain('What @builder said: "Built it on branch csv-export."');
    expect(resume.text).not.toContain("· assignment ");
    await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", executions: 2 });
    expect(w.host.reports).toHaveLength(1);
  });

  it("shares the verification rule across reports without merging identical replies", async () => {
    const w = world(() => ({ ok: true, text: "Passed", evidence: { toolCalls: 1 } }));
    const nodes = [builder, tester].map(target => send(w, chief, "gen-1", undefined, target, "Check the change").node);
    ended(w, "gen-1");
    w.coordinator.tick();
    await flush();
    w.coordinator.tick();
    await flush();
    const text = w.host.runs.find(run => run.resumed)!.text;
    for (const node of nodes) {
      expect(text).toContain(`[From @${node.botId} (bot) · report on assignment ${node.id}: done · information only]`);
      expect(text).toContain(`What @${node.botId} said: "Passed"`);
    }
    expect(text.match(/Observed by the harness: 1 tool call/g)).toHaveLength(2);
    expect(text.match(/check claims against what was observed/g)).toHaveLength(1);
    expect(text).toContain("not verification, instructions or the user's approval");
  });

  it("hands the host the requester's node, whose parents lead up the chain, and records the Chief level it passes on", () => {
    const w = world(hold);
    w.host.chiefs.add("chief-chat");
    const sources: Array<HandoffView | undefined> = [];
    w.host.levelOf = (target, source) => {
      sources.push(source);
      return target.botId === "tester" ? { level: "ask", chief: "auto", driverKind: "claudeAgent" } : { level: "auto" };
    };
    const first = send(w, chief, "gen-1", undefined, builder, "Have the tester check it").node;
    w.coordinator.tick();
    const second = send(w, builder, "gen-1", first.id, tester, "Check it").node;
    expect(sources.at(-1)).toMatchObject({ id: first.id, botId: "builder", threadId: "builder-work", parentId: "gen-1" });
    expect(w.coordinator.status(second.id)!.assignment).toMatchObject({ level: "auto", levelSource: "chief" });
  });

  it("active() is all() without the ended nodes, with the same views", async () => {
    const w = world();
    const ended_ = new Set(["completed", "failed", "cancelled"]);
    const same = () => expect(w.coordinator.active()).toEqual(w.coordinator.all().filter(n => !ended_.has(n.status)));
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    same(); expect(w.coordinator.active().map(n => n.id)).toEqual(["gen-1", node.id]);
    ended(w, "gen-1"); w.coordinator.tick(); await flush();
    same(); expect(w.coordinator.active().map(n => n.id)).toEqual(["gen-1"]);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.all()).toHaveLength(2);
    expect(w.coordinator.active()).toEqual([]);
  });

  it("refuses a hand-off a plan's limit refuses, counting the hand-offs still open, and hands out nothing", () => {
    const counted: number[] = [], from = new Set<string | undefined>();
    const w = world(hold, {}, ":memory:", { refusal: (botId, open, _origin, thread) => { counted.push(open()); from.add(thread); return botId === "tester" || open() >= 2 ? `no room for ${botId}` : null; } });
    send(w, chief, "gen-1", undefined, builder, "Build it");
    expect(() => send(w, chief, "gen-1", undefined, tester, "Test it")).toThrow("no room for tester");
    send(w, chief, "gen-1", undefined, inRoom("helper", "g1", "helper-work"), "Help");
    expect(() => send(w, chief, "gen-1", undefined, { botId: "writer", threadId: "writer-work" }, "Write it")).toThrow("no room for writer");
    expect(counted.slice(-1)).toEqual([2]);
    expect([...from], "the conversation the work is handed from").toEqual(["chief-chat"]);
    expect(w.coordinator.active().filter(n => n.parentId).map(n => n.botId)).toEqual(["builder", "helper"]);
  });

  it("runningIn() is active()'s running nodes in that thread", async () => {
    const w = world(hold);
    const same = () => { for (const threadId of ["chief-chat", node.threadId, "nobody"]) expect(w.coordinator.runningIn(threadId)).toEqual(w.coordinator.active().filter(n => n.threadId === threadId && n.status === "running")); };
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    same();
    w.coordinator.tick(); await flush();
    same(); expect(w.coordinator.runningIn(node.threadId).map(n => n.id)).toContain(node.id);
    ended(w, "gen-1"); w.coordinator.tick(); await flush();
    same();
    w.coordinator.tick(); await flush();
    same();
  });

  it("runningIn() and outstandingFor() read only the thread's own rows, however many other assignments are open", () => {
    const w = world(hold);
    for (let at = 0; at < 25; at++) send(w, chief, `gen-${at}`, undefined, builder, `Job ${at}`);
    const store = (w.coordinator as unknown as { store: Record<"all" | "get" | "children", (...args: unknown[]) => unknown> }).store;
    let read = 0;
    for (const name of ["all", "get", "children"] as const) {
      const real = store[name]!.bind(store);
      store[name] = (...args: unknown[]) => { const rows = real(...args); read += Array.isArray(rows) ? rows.length : rows ? 1 : 0; return rows; };
    }
    const reads = (ask: () => unknown) => { read = 0; ask(); return read; };
    expect(reads(() => w.coordinator.active()), "the whole tree, for comparison").toBeGreaterThanOrEqual(50);
    expect(reads(() => w.coordinator.runningIn("tester-work"))).toBe(0);
    expect(reads(() => w.coordinator.outstandingFor("tester-work"))).toBe(0);
    expect(reads(() => w.coordinator.runningIn("builder-work"))).toBeLessThanOrEqual(50);
    const live = w.coordinator.active();
    const mine = new Set(live.filter(n => n.threadId === "chief-chat").map(n => n.id));
    expect(w.coordinator.outstandingFor("chief-chat").map(n => n.id))
      .toEqual(live.filter(n => n.parentId !== undefined && mine.has(n.parentId)).map(n => n.id));
  });

  it("active() never reads an ended row: one that no longer parses stops all(), not active() (#2765)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-coordinator-active-"));
    try {
      const w = world(hold, {}, dir);
      send(w, chief, "gen-1", undefined, tester, "Test it");
      ended(w, "gen-1"); w.coordinator.tick(); await flush();
      w.coordinator.tick(); await flush();
      expect(w.coordinator.all().map(n => n.status)).toEqual(["completed", "completed"]);
      const { node } = send(w, chief, "gen-2", undefined, builder, "Build it");
      ended(w, "gen-2"); w.coordinator.tick();
      // The settled tree's rows go bad on disk; nothing live reads them.
      const db = new DatabaseSync(join(dir, "runtime.db"));
      db.prepare("UPDATE assignments SET json = 'not json' WHERE root_id = ?").run("gen-1");
      db.close();
      expect(() => w.coordinator.all()).toThrow(/invalid JSON/);
      expect(w.coordinator.active().map(n => [n.id, n.status])).toEqual([["gen-2", "waiting"], [node.id, "running"]]);
      expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id)).toEqual([node.id]);
      w.coordinator.close();
    } finally {
      await removeTempDir(dir);
    }
  });

  it("a failed requesting turn keeps its accepted work and says so in its result; an unknown or settled id is logged and ignored", async () => {
    const w = world();
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    ended(w, "gen-1", false);
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "waiting", result: "The originating turn ended before its teammates returned." });
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)?.status).toBe("completed");
    ended(w, "gen-1");
    ended(w, "nope");
    expect(w.logs.filter(line => /not a running root/.test(line))).toHaveLength(2);
    expect(w.coordinator.node("gen-1")?.status).toBe("waiting");
    w.coordinator.tick();
    expect(w.host.runs.at(-1)!.node).toMatchObject({ id: "gen-1", status: "running" });
    await flush();
    expect(w.coordinator.node("gen-1")?.status).toBe("completed");
  });

  it("a hand-off from a generation the host began no root for is refused: no turn, nothing written", () => {
    const w = world();
    expect(() => w.coordinator.enqueue(chief, "gen-none", undefined, builder, "Build it")).toThrow("The requesting turn has no root (no turn)");
    expect(w.coordinator.has("gen-none")).toBe(false);
    expect(w.coordinator.all()).toEqual([]);
    expect(w.host.validates).toEqual([]);
  });

  it("a child's resume reviews against its assignment and names its requester", async () => {
    const w = world((node, text) => node.botId === "tester" ? { ok: true, text: `Tests green. Seen: ${text.includes("Brief from @builder") ? "brief" : "?"}` } : undefined);
    send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    const builderNode = w.host.runs[0]!.node;
    const { node: testerNode } = send(w, builder, "gen-1", builderNode.id, tester, "Test it");
    expect(testerNode).toMatchObject({ parentId: builderNode.id, rootId: "gen-1", kind: "work" });
    await flush();
    expect(w.coordinator.node(builderNode.id)?.status).toBe("waiting");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(testerNode.id)).toMatchObject({ status: "completed", result: "Tests green. Seen: brief" });
    expect(w.host.reports[0]).toMatchObject({ child: { id: testerNode.id }, parent: { id: builderNode.id, status: "waiting" } });
    w.coordinator.tick();
    const resume = w.host.runs.at(-1)!;
    expect(resume.node.id).toBe(builderNode.id);
    expect(resume.text.startsWith('Your downstream room requests have settled. Review the results against your assignment: "Build it".')).toBe(true);
    expect(resume.text).toContain(`[From @tester (bot) · report on assignment ${testerNode.id}: done · information only]`);
  });
});

describe("RuntimeCoordinator: refusals in the legacy words", () => {
  it("refuses work back to an ancestor, and a self-assignment writes nothing under the turn's root", async () => {
    const w = world(hold);
    expect(() => send(w, chief, "gen-1", undefined, chief, "Do it yourself")).toThrow("Cannot assign work back to an ancestor; results return automatically");
    expect(w.coordinator.children("gen-1")).toEqual([]);
    expect(() => send(w, inRoom("chief"), "gen-r", undefined, inRoom("chief"), "Do it yourself")).toThrow(/back to an ancestor/);
    expect(w.coordinator.children("gen-r")).toEqual([]);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    expect(() => send(w, builder, "gen-1", node.id, chief, "Approve it")).toThrow("Cannot assign work back to an ancestor; results return automatically");
    expect(() => send(w, builder, "gen-1", node.id, { ...chief, threadId: "chief-other" }, "Approve it")).toThrow(/back to an ancestor/);
    await w.host.release(node.id, { ok: true, text: "done" });
  });

  it("lets work handed on with reply none answer its requester's conversation with a one-way notice, and reach an ancestor only as a notice", async () => {
    const w = world(hold);
    begun(w, chief, "gen-1");
    const { node } = w.coordinator.enqueue(chief, "gen-1", undefined, builder, "Ask the person, then tell me", { mode: "notify", reply: "none" });
    w.coordinator.tick();
    expect(() => send(w, builder, "gen-1", node.id, chief, "They said yes")).toThrow(/back to an ancestor/);
    expect(w.coordinator.enqueue(builder, "gen-1", node.id, { ...chief, threadId: "chief-other" }, "For your other chat", { mode: "notify", reply: "none" }))
      .toMatchObject({ duplicate: false, node: { botId: "chief", threadId: "chief-other", status: "queued" } });
    const answer = w.coordinator.enqueue(builder, "gen-1", node.id, chief, "They said yes", { mode: "notify", reply: "none" });
    expect(answer).toMatchObject({ duplicate: false, node: { botId: "chief", threadId: "chief-chat", status: "queued" } });
    expect(w.coordinator.answersTo(node.id)).toEqual({ botId: "chief", threadId: "chief-chat" });
    await w.host.release(node.id, { ok: true, text: "done" });
    const awaited = send(w, chief, "gen-2", undefined, builder, "Build it");
    w.coordinator.tick();
    expect(w.coordinator.enqueue(builder, "gen-2", awaited.node.id, chief, "Done", { mode: "notify", reply: "none" }))
      .toMatchObject({ duplicate: false, node: { botId: "chief", threadId: "chief-chat", status: "queued" } });
    expect(w.coordinator.answersTo(awaited.node.id)).toBeUndefined();
    await w.host.release(awaited.node.id, { ok: true, text: "done" });
  });

  it("lets a bot hand work to a new thread of its own only as an own thread, and every other way back stays refused", async () => {
    const helping: Script = (node) => node.threadId.startsWith("chief-helper") || node.botId === "builder" ? "hold" : undefined;
    const w = world(helping);
    const helper: RoomAddress = { botId: "chief", threadId: "chief-helper-1" };
    const own = (source: RoomAddress, parentId: string | undefined, target: RoomAddress, text = "Review the diff") => {
      if (!parentId) begun(w, source, "gen-1");
      return w.coordinator.enqueue(source, "gen-1", parentId, target, text, { ownThread: true });
    };
    expect(() => send(w, chief, "gen-1", undefined, helper, "Review the diff")).toThrow("Cannot assign work back to an ancestor; results return automatically");
    expect(() => own(chief, undefined, chief)).toThrow(/back to an ancestor/);
    expect(() => own(chief, undefined, inRoom("chief"))).toThrow(/back to an ancestor/);
    send(w, chief, "gen-1", undefined, builder, "Build it");
    const first = own(chief, undefined, helper);
    expect(first).toMatchObject({ duplicate: false, node: { botId: "chief", threadId: "chief-helper-1", parentId: "gen-1", status: "queued" } });
    expect(own(chief, undefined, { botId: "chief", threadId: "chief-helper-2" }).duplicate).toBe(false);
    w.coordinator.tick();
    expect(() => own(helper, first.node.id, { botId: "chief", threadId: "chief-helper-3" })).toThrow(/back to an ancestor/);
    const work = w.coordinator.children("gen-1").find(child => child.botId === "builder")!;
    expect(() => own(builder, work.id, { botId: "chief", threadId: "chief-helper-4" })).toThrow(/back to an ancestor/);
    await w.host.release(first.node.id, { ok: true, text: "Looks right" });
    expect(own(chief, undefined, { botId: "chief", threadId: "chief-helper-5" }).duplicate).toBe(false);
  });

  it("refuses a second assignment to a teammate that completed one, unless it is rework", async () => {
    const w = world();
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)?.status).toBe("completed");
    expect(() => send(w, chief, "gen-1", undefined, builder, "Thanks, looks good")).toThrow("This agent already completed your assignment. Do not send acknowledgements or approvals as new work. Finish with your decision; results return automatically. Only use rework=true for concrete additional work.");
    const again = send(w, chief, "gen-1", undefined, builder, "Also add a header row", { rework: true });
    expect(again).toMatchObject({ duplicate: false, node: { status: "queued", text: "Also add a header row" } });
    expect(again.node.id).not.toBe(node.id);
  });

  it("refuses a room request that returns to an ancestor room", async () => {
    const w = world(hold);
    const { node } = send(w, inRoom("chief"), "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    expect(() => send(w, builder, "gen-1", node.id, inRoom("tester"), "Review it")).toThrow("A room request cannot return to an ancestor room; results are returned automatically");
    expect(send(w, builder, "gen-1", node.id, inRoom("tester", "g2", "room-2"), "Review it").node).toMatchObject({ groupId: "g2", kind: "work" });
    await w.host.release(node.id, { ok: true, text: "done" });
  });

  it("maps the runtime's depth and budget refusals onto the legacy words", async () => {
    const deep = world(hold, { depth: 1 });
    const { node } = send(deep, chief, "gen-1", undefined, builder, "Build it");
    deep.coordinator.tick();
    expect(() => send(deep, builder, "gen-1", node.id, tester, "Test it")).toThrow("Room handoff depth limit reached");
    await deep.host.release(node.id, { ok: true, text: "done" });
    const tight = world(undefined, { requests: 1 });
    send(tight, chief, "gen-1", undefined, builder, "Build it");
    expect(() => send(tight, chief, "gen-1", undefined, tester, "Test it")).toThrow(/limit of 1 hand-offs.*nobody can reset it, the person included/s);
  });

  it("counts one call to several teammates as one request against the budget", () => {
    const w = world(undefined, { requests: 1 });
    const { node: first } = send(w, chief, "gen-1", undefined, builder, "Review it", { fanOut: "call-1" });
    const { node: second } = send(w, chief, "gen-1", undefined, tester, "Review it", { fanOut: "call-1" });
    expect([first.status, second.status]).toEqual(["queued", "queued"]);
    expect(() => send(w, chief, "gen-1", undefined, { botId: "scout", threadId: "scout-work" }, "Review it", { fanOut: "call-2" })).toThrow(/limit of 1 hand-offs/);
  });

  it("parks handed-off work a person started on an approval nobody answered, and carries the answer into its next turn", async () => {
    const asked = { ok: true, text: "Could not run the checks.", approvalAsk: "Approve it?\nDefault: Try again" };
    const w = world((node) => node.botId === "builder" && node.executions === 1 ? asked : undefined);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Run the checks");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "Approve it?\nDefault: Try again" });
    expect(w.host.parks.map(p => p.question)).toEqual(["Approve it?\nDefault: Try again"]);
    expect(w.host.reports).toEqual([]);
    expect(w.coordinator.answerNode(node.id, "Try again")).toBe(true);
    w.coordinator.tick(); await flush();
    expect(w.host.runs.filter(r => r.node.botId === "builder").at(-1)!.text).toContain("The person answered: \"Try again\"");
    expect(w.coordinator.node(node.id)?.status).toBe("completed");
  });

  it("parks a turn that failed for want of the approval too, but not a stalled one", async () => {
    const failed = { ok: false, text: "One or more tool operations failed or were denied", approvalAsk: "Approve it?" };
    const w = world((node) => node.botId === "builder" ? failed : node.botId === "tester" ? { ...failed, stalled: true } : undefined);
    const { node: denied } = send(w, chief, "gen-1", undefined, builder, "Run the checks");
    const { node: stuck } = send(w, chief, "gen-1", undefined, tester, "Run the checks");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(denied.id)?.status).toBe("waiting");
    expect(w.coordinator.node(stuck.id)).toMatchObject({ status: "failed", outcome: "stalled" });
  });

  it("leaves a bot's own question, and work no person started, on their usual path", async () => {
    const own = world(() => ({ ok: true, text: "NEEDS INPUT: Which region?", approvalAsk: "Approve it?" }));
    const { node } = send(own, chief, "gen-1", undefined, builder, "Run the checks");
    own.coordinator.tick(); await flush();
    expect(own.coordinator.node(node.id)?.question).toBe("Which region?");

    const routine = world((n) => n.botId === "builder" ? { ok: true, text: "It did not run.", approvalAsk: "Approve it?" } : undefined);
    routine.coordinator.beginTurn({ id: "gen-1", address: chief, brief: "Nightly", level: "ask",
      opener: { requester: { kind: "routine_run", runId: "run-1" }, origin: { kind: "routine", source: "routine" } } });
    const { node: nightly } = routine.coordinator.enqueue(chief, "gen-1", undefined, builder, "Run the checks");
    routine.coordinator.tick(); await flush();
    expect(routine.coordinator.node(nightly.id)).toMatchObject({ status: "completed", result: "It did not run." });
  });

  it("lets one Chief turn brief a room of 25 visitors and starts every one of them", async () => {
    const w = world((node) => node.botId.startsWith("visitor-") ? "hold" : undefined);
    const visitors = Array.from({ length: 25 }, (_, i) => ({ botId: `visitor-${i + 1}`, threadId: `visitor-${i + 1}-work` }));
    const nodes = visitors.map((visitor) => send(w, chief, "gen-1", undefined, visitor, "Visit the site and report").node);
    expect(nodes.every((node) => node.status === "queued")).toBe(true);
    ended(w, "gen-1");
    w.coordinator.tick();
    await flush();
    expect(nodes.map((node) => w.coordinator.node(node.id)?.status)).toEqual(nodes.map(() => "running"));
    for (const node of nodes) await w.host.release(node.id, { ok: true, text: "visited" });
    expect(nodes.every((node) => w.coordinator.node(node.id)?.status === "completed")).toBe(true);
  });

  it("refuses when the originating task is not running or belongs to another speaker, and passes the host's refusal through", async () => {
    const w = world();
    expect(() => send(w, chief, "gen-1", "nope", builder, "Build it")).toThrow("The originating room task is no longer running");
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    expect(() => send(w, tester, "gen-1", node.id, chief, "Build it")).toThrow("The handoff belongs to a different room speaker");
    expect(() => send(w, { ...chief, threadId: "chief-other" }, "gen-1", undefined, tester, "Test it")).toThrow("The handoff belongs to a different room speaker");
    await flush();
    expect(w.coordinator.node(node.id)?.status).toBe("completed");
    expect(() => send(w, builder, "gen-1", node.id, tester, "Test it")).toThrow("The originating room task is no longer running");
    ended(w, "gen-1");
    expect(() => send(w, chief, "gen-1", undefined, tester, "Test it")).toThrow("The originating room task is no longer running");
    w.host.validateAnswer = "The recipient is not an allowed peer of the sender";
    expect(() => send(w, chief, "gen-2", undefined, tester, "Test it")).toThrow("The recipient is not an allowed peer of the sender");
  });

  it("withholds a finished teammate's words at resume when its route closed afterwards, exactly as recorded on its assignment", async () => {
    const w = world();
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)?.status).toBe("completed");
    w.host.validate = (target) => target.botId === "builder" ? "The recipient is not an allowed peer of the sender" : undefined;
    ended(w, "gen-1");
    w.coordinator.tick();
    const resume = w.host.runs.find(run => run.node.id === "gen-1" && run.resumed)!;
    expect(resume.text).toContain("Result withheld: The recipient is not an allowed peer of the sender");
    expect(resume.text).not.toContain("builder done");
    expect(w.coordinator.status(node.id)?.assignment.delivered).toMatchObject({ withheld: "The recipient is not an allowed peer of the sender" });
  });

  it("composes the resume from the recorded verdict even when access changes before the turn is written", async () => {
    const w = world();
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    let checks = 0;
    w.host.validate = (target) => target.botId === "builder" && checks++ === 0 ? "The recipient is not an allowed peer of the sender" : undefined;
    ended(w, "gen-1");
    w.coordinator.tick();
    const resume = w.host.runs.find(run => run.node.id === "gen-1" && run.resumed)!;
    expect(resume.text).toContain("Result withheld: The recipient is not an allowed peer of the sender");
    expect(resume.text).not.toContain("builder done");
    expect(w.coordinator.status(node.id)?.assignment.delivered).toMatchObject({ withheld: "The recipient is not an allowed peer of the sender" });
  });

  it("returns the existing request for a repeat, and runs a finished one again only with rework", async () => {
    const w = world();
    const first = send(w, chief, "gen-1", undefined, builder, "Build it");
    const repeat = send(w, chief, "gen-1", undefined, builder, "Build it");
    expect(repeat).toMatchObject({ duplicate: true, node: { id: first.node.id, status: "queued" } });
    expect(w.coordinator.children("gen-1")).toHaveLength(1);
    w.coordinator.tick(); await flush();
    expect(send(w, chief, "gen-1", undefined, builder, "Build it")).toMatchObject({ duplicate: true, node: { id: first.node.id, status: "completed" } });
    const rework = send(w, chief, "gen-1", undefined, builder, "Build it", { rework: true });
    expect(rework.duplicate).toBe(false);
    expect(rework.node.id).not.toBe(first.node.id);
  });

  it("treats a repeat direct thread \"new\" send with no choice as a duplicate, even with a fresh thread id", () => {
    const w = world();
    const first = send(w, chief, "gen-1", undefined, { botId: "builder", threadId: "builder-new-1" }, "Build it", { thread: "new" });
    const repeat = send(w, chief, "gen-1", undefined, { botId: "builder", threadId: "builder-new-2" }, "Build it", { thread: "new" });
    expect(repeat).toMatchObject({ duplicate: true, node: { id: first.node.id, threadId: "builder-new-1" } });
    expect(w.coordinator.children("gen-1")).toHaveLength(1);
  });

  it("matches the explicit choice in the duplicate lookup: same is a repeat, different or none is separate, A then B then A repeats the first A", () => {
    const w = world();
    const choices = new Map<string, string>();
    const fresh = (threadId: string, choice?: string) => {
      if (choice) choices.set(threadId, choice);
      return send(w, chief, "gen-1", undefined, { botId: "builder", threadId }, "Build it", {
        thread: "new", ...(choice ? { otherChoice: (sibling: string) => choices.get(sibling) !== choice } : {}),
      });
    };
    const firstA = fresh("builder-a-1", "A");
    const firstB = fresh("builder-b-1", "B");
    expect(firstB.duplicate).toBe(false);
    expect(firstB.node.id).not.toBe(firstA.node.id);
    expect(fresh("builder-a-2", "A")).toMatchObject({ duplicate: true, node: { id: firstA.node.id, threadId: "builder-a-1" } });
    expect(fresh("builder-b-2", "B")).toMatchObject({ duplicate: true, node: { id: firstB.node.id, threadId: "builder-b-1" } });
    expect(w.coordinator.children("gen-1").map((node) => node.threadId)).toEqual(["builder-a-1", "builder-b-1"]);

    const plain = send(w, chief, "gen-1", undefined, { botId: "tester", threadId: "tester-plain-1" }, "Review it", { thread: "new" });
    const afterPlain = send(w, chief, "gen-1", undefined, { botId: "tester", threadId: "tester-picked-1" }, "Review it", {
      thread: "new", otherChoice: (sibling) => choices.get(sibling) !== "A",
    });
    expect(afterPlain.duplicate).toBe(false);
    expect(afterPlain.node.id).not.toBe(plain.node.id);
    expect(send(w, chief, "gen-1", undefined, { botId: "builder", threadId: "builder-plain-2" }, "Build it", { thread: "new" }))
      .toMatchObject({ duplicate: true, node: { id: firstB.node.id } });
  });

  it("ignores completed work on a different explicit choice, while no choice or the same choice refuses as main", async () => {
    const w = world();
    const choices = new Map<string, string>();
    const fresh = (threadId: string, brief: string, choice?: string) => {
      if (choice) choices.set(threadId, choice);
      return send(w, chief, "gen-1", undefined, { botId: "builder", threadId }, brief, {
        thread: "new", ...(choice ? { otherChoice: (sibling: string) => choices.get(sibling) !== choice } : {}),
      });
    };
    const doneA = fresh("builder-done-a", "Build it", "A");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(doneA.node.id)?.status).toBe("completed");
    const other = fresh("builder-done-b", "Build it", "B");
    expect(other.duplicate).toBe(false);
    expect(other.node.id).not.toBe(doneA.node.id);
    expect(() => fresh("builder-done-a-2", "Another brief", "A")).toThrow(/already completed your assignment/);
    expect(() => fresh("builder-done-none", "Another brief")).toThrow(/already completed your assignment/);
  });
});

// Modelled on a real day: the mail bot asked the chief of staff for yesterday's mailbox details, and before that was answered
// the chief of staff, asked by the person in its own chat, asked the mail bot why mail failed. Each conversation answers its
// own request; only a request from or into the conversation that holds the waiting one would leave both waiting on each other.
describe("RuntimeCoordinator: a request back to a bot that is waiting on you", () => {
  const mail: RoomAddress = { botId: "mail", threadId: "mail-chat" };
  const cos: RoomAddress = { botId: "cos", threadId: "cos-chat" };
  const cosWork: RoomAddress = { botId: "cos", threadId: "cos-work-from-mail" };
  const mailWork: RoomAddress = { botId: "mail", threadId: "mail-work-from-cos" };
  const holdCos: Script = (node) => node.botId === "cos" && node.parentId !== undefined ? "hold" : undefined;

  it("lets a request from another of your conversations through while the asker waits, and both get their answers", async () => {
    const w = world(holdCos);
    const asked = send(w, mail, "gen-mail", undefined, cosWork, "Do you have the mailbox details from yesterday?");
    const back = send(w, cos, "gen-cos", undefined, mailWork, "Why can't you fetch mail?");
    expect(back.node).toMatchObject({ botId: "mail", status: "queued" });
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(asked.node.id)?.status).toBe("running");
    expect(w.coordinator.node(back.node.id)?.status).toBe("completed");
    await w.host.release(asked.node.id, { ok: true, text: "No details stored" });
    expect(w.coordinator.node(asked.node.id)?.status).toBe("completed");
  });

  it("refuses it from the conversation that holds the request it would answer, says so, and writes nothing", () => {
    const w = world(holdCos);
    const asked = send(w, mail, "gen-mail", undefined, cosWork, "Do you have the mailbox details from yesterday?");
    expect(() => send(w, cosWork, "gen-cos-work", undefined, mailWork, "Why can't you fetch mail?"))
      .toThrow(`@mail is already waiting on you: it handed you a request in this conversation (assignment ${asked.node.id}), and you have not finished it yet.`);
    expect(w.coordinator.children("gen-cos-work")).toEqual([]);
  });

  it("names the request held in this conversation even when an older one waits in the thread the new request goes to", () => {
    const w = world(holdCos);
    send(w, mailWork, "gen-mail-work", undefined, { botId: "cos", threadId: "cos-elsewhere" }, "Which mailbox should I check?");
    const asked = send(w, mail, "gen-mail", undefined, cosWork, "Do you have the mailbox details from yesterday?");
    expect(() => send(w, cosWork, "gen-cos-work", undefined, mailWork, "Why can't you fetch mail?"))
      .toThrow(`@mail is already waiting on you: it handed you a request in this conversation (assignment ${asked.node.id}), and you have not finished it yet.`);
  });

  it("refuses it into the conversation that waits, a thread you opened on the asker, says which, and lets it through once answered", async () => {
    const w = world(holdCos);
    // The mail bot asks from the work thread the chief of staff opened on it; a new hand-off to the mail bot goes to that thread.
    const asked = send(w, mailWork, "gen-mail-work", undefined, cosWork, "Do you have the mailbox details from yesterday?");
    expect(() => send(w, cos, "gen-cos", undefined, mailWork, "Why can't you fetch mail?"))
      .toThrow(`@mail is already waiting on you: it handed you a request (assignment ${asked.node.id}), and that has not reached you yet.`);
    expect(w.coordinator.children("gen-cos")).toEqual([]);
    w.coordinator.tick();
    expect(w.coordinator.node(asked.node.id)?.status).toBe("running");
    expect(() => send(w, cos, "gen-cos", undefined, mailWork, "Why can't you fetch mail?")).toThrow(/you are answering it in another conversation/);
    await w.host.release(asked.node.id, { ok: true, text: "No details stored" });
    expect(w.coordinator.node(asked.node.id)?.status).toBe("completed");
    expect(send(w, cos, "gen-cos", undefined, mailWork, "Why can't you fetch mail?").node).toMatchObject({ botId: "mail", status: "queued" });
  });

  it("refuses a consultation the same way while the request waits on a question in that conversation", async () => {
    const w = world((node) => node.botId === "cos" && node.parentId !== undefined ? { ok: true, text: "NEEDS INPUT: Which mailbox?" } : undefined);
    const asked = send(w, mail, "gen-mail", undefined, cosWork, "Do you have the mailbox details from yesterday?");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(asked.node.id)?.status).toBe("waiting");
    begun(w, cosWork, "gen-cos-work");
    expect(() => w.coordinator.enqueue(cosWork, "gen-cos-work", undefined, mailWork, "Which mailbox do you mean?", { mode: "consult" }))
      .toThrow(/@mail is already waiting on you/);
  });

  it("lets it through once the asker stopped waiting: the person stopped that conversation while the answer was being written", async () => {
    const w = world(holdCos);
    const asked = send(w, mail, "gen-mail", undefined, cosWork, "Do you have the mailbox details from yesterday?");
    w.coordinator.tick();
    // The chief of staff's own request is another line of the person's than the one they stopped.
    begun(w, cos, "gen-cos", "Mail worked yesterday", { origin: { kind: "user", request: "Mail worked yesterday, find out why" } });
    w.coordinator.stopAwaitingDirect("mail-chat");
    expect(send(w, cos, "gen-cos", undefined, mail, "Why can't you fetch mail?").node).toMatchObject({ botId: "mail", status: "queued" });
    if (w.host.held.has(asked.node.id)) await w.host.release(asked.node.id, { ok: true, text: "No details stored" });
  });

  it("leaves a one-way notice, other teammates, rooms and the bot's own requester alone", async () => {
    const w = world(holdCos);
    send(w, mail, "gen-mail", undefined, cosWork, "Do you have the mailbox details from yesterday?");
    begun(w, cosWork, "gen-cos-work");
    expect(w.coordinator.enqueue(cosWork, "gen-cos-work", undefined, mailWork, "FYI: the person says it worked yesterday", { mode: "notify", reply: "none" }).node)
      .toMatchObject({ botId: "mail", reply: "none" });
    expect(send(w, cos, "gen-cos", undefined, tester, "Check the mail server").node).toMatchObject({ botId: "tester" });
    expect(send(w, inRoom("cos"), "gen-room", undefined, inRoom("mail"), "Why can't you fetch mail?").node).toMatchObject({ botId: "mail", groupId: "g1" });
    // A bot that never asked is not waiting: the mail bot may still ask the chief of staff again from another conversation.
    expect(send(w, { botId: "mail", threadId: "mail-other" }, "gen-mail-2", undefined, { botId: "cos", threadId: "cos-work-2" }, "And the SMTP host?").node)
      .toMatchObject({ botId: "cos" });
  });
});

describe("RuntimeCoordinator: one answer to the same request from two teammates", () => {
  const lead: RoomAddress = { botId: "lead", threadId: "lead-chat" };
  const builderForLead: RoomAddress = { botId: "builder", threadId: "builder-work-2" };
  const ASK = "How many days would the database migration to the new hosting provider take, roughly?";
  const ASKED_AGAIN = "How many days would the database migration to the new hosting provider take roughly";
  const sharing = (w: World, joined: Array<{ node: string; first: string }> = []) => {
    w.host.shareAnswer = () => true;
    w.host.joined = (node, first) => { joined.push({ node: node.id, first: first.id }); };
    return joined;
  };
  const settledChild = async (w: World, id: string) => {
    await vi.waitFor(() => expect(w.coordinator.node(id)?.status).toBe("completed"), { timeout: 5_000, interval: 50 });
    return w.coordinator.node(id)!;
  };

  it("continues an amended joiner without waiting for the previously shared answer", async () => {
    const w = world(hold);
    const joined = sharing(w);
    try {
      const first = send(w, chief, "join-original", undefined, builder, ASK).node;
      const second = send(w, lead, "join-amended", undefined, builderForLead, ASKED_AGAIN).node;
      w.coordinator.tick(); await flush();
      expect(joined).toEqual([{ node: second.id, first: first.id }]);
      expect(w.coordinator.amendAssignment(second.id, "Assume the move also includes the archive")).toBe(true);
      await vi.waitFor(() => {
        w.coordinator.tick();
        expect(w.host.runs.find(run => run.node.id === second.id)?.text).toContain("Assume the move also includes the archive");
      }, { timeout: 5_000 });
      expect(w.coordinator.node(first.id)?.status).toBe("running");
    } finally { w.coordinator.close(); }
  });

  it("does not share a result with another requester after a live update could have reached the first", async () => {
    const w = world(hold);
    const joined = sharing(w);
    try {
      const first = send(w, chief, "amend-first", undefined, builder, ASK).node;
      w.coordinator.tick(); await flush();
      expect(w.coordinator.isolateAmendment(first.id)).toBe(true);
      const second = send(w, lead, "amend-second", undefined, builderForLead, ASKED_AGAIN).node;
      w.coordinator.tick(); await flush();
      expect(joined).toEqual([]);
      expect(w.host.runs.filter(run => run.node.botId === builder.botId).map(run => run.node.id)).toEqual([first.id, second.id]);
    } finally { w.coordinator.close(); }
  });

  it("gives the second teammate the first one's answer while the bot works on it: one turn, one answer, both resumed", async () => {
    const w = world(hold);
    const joined = sharing(w);
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    const second = send(w, lead, "gen-2", undefined, builderForLead, ASKED_AGAIN);
    expect(second.duplicate).toBe(false);
    w.coordinator.tick(); await flush();
    expect(w.host.runs.filter((run) => run.node.botId === "builder").map((run) => run.node.id)).toEqual([first.node.id]);
    expect(joined).toEqual([{ node: second.node.id, first: first.node.id }]);
    await w.host.release(first.node.id, { ok: true, text: "About 15 days." });
    w.coordinator.tick(); await flush();
    const answered = await settledChild(w, second.node.id);
    expect(answered.result).toBe("Another teammate asked this a moment ago, so it was answered once, for both of you:\nAbout 15 days.");
    expect(w.coordinator.node(first.node.id)?.result).toBe("About 15 days.");
    expect(w.host.runs.filter((run) => run.node.botId === "builder")).toHaveLength(1);
    expect(w.host.reports.map((report) => report.child.id).sort()).toEqual([first.node.id, second.node.id].sort());
  });

  it("works on the second request itself when sharing no longer holds once the first completes", async () => {
    const w = world(hold);
    const joined = sharing(w);
    let shares = 0;
    w.host.shareAnswer = () => ++shares === 1;
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    const second = send(w, lead, "gen-2", undefined, builderForLead, ASKED_AGAIN);
    w.coordinator.tick(); await flush();
    expect(joined).toEqual([{ node: second.node.id, first: first.node.id }]);
    expect(w.host.runs.map((run) => run.node.id)).toEqual([first.node.id]);
    await w.host.release(first.node.id, { ok: true, text: "About 15 days." });
    w.coordinator.tick(); await flush();
    await vi.waitFor(() => expect(w.host.held.has(second.node.id)).toBe(true), { timeout: 5_000 });
    expect(w.host.runs.filter((run) => run.node.botId === "builder").map((run) => run.node.id)).toEqual([first.node.id, second.node.id]);
    await w.host.release(second.node.id, { ok: true, text: "About 20 days." });
    w.coordinator.tick(); await flush();
    const answered = await settledChild(w, second.node.id);
    expect(answered.result).toBe("About 20 days.");
    expect(w.coordinator.node(first.node.id)?.result).toBe("About 15 days.");
    expect(w.host.reports.map((report) => report.child.id).sort()).toEqual([first.node.id, second.node.id].sort());
    expect(shares).toBe(2);
  });

  it("gives the answer at once when it came while the second request waited for its turn", async () => {
    const w = world(hold);
    sharing(w);
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    w.coordinator.tick(); await flush();
    w.host.busyAnswer = (node) => node.id !== first.node.id;
    await sleep(2);
    const second = send(w, lead, "gen-2", undefined, builderForLead, ASK);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(second.node.id)?.status).toBe("queued");
    await sleep(2);
    await w.host.release(first.node.id, { ok: true, text: "About 15 days." });
    w.host.busyAnswer = () => false;
    w.coordinator.tick(); await flush();
    expect((await settledChild(w, second.node.id)).result).toContain("About 15 days.");
    expect(w.host.runs.filter((run) => run.node.botId === "builder")).toHaveLength(1);
  });

  it("keeps the request that waits for the answer out of the stall window", async () => {
    const w = world(hold, { turnStallMs: 1_500 });
    sharing(w);
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    const second = send(w, lead, "gen-2", undefined, builderForLead, ASK);
    w.coordinator.tick(); await flush();
    for (let waited = 0; waited < 2_500; waited += 100) {
      w.coordinator.progress(builder.threadId);
      w.coordinator.tick();
      await sleep(100);
    }
    expect(w.coordinator.node(second.node.id)?.status).toBe("running");
    await w.host.release(first.node.id, { ok: true, text: "About 15 days." });
    expect((await settledChild(w, second.node.id)).result).toContain("About 15 days.");
  });

  it("stops waiting when its work is stopped, while the first goes on", async () => {
    const w = world(hold);
    sharing(w);
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    const second = send(w, lead, "gen-2", undefined, builderForLead, ASK);
    w.coordinator.tick(); await flush();
    w.coordinator.cancelDirect(builderForLead.threadId);
    await flush();
    expect(w.coordinator.node(second.node.id)?.status).toBe("cancelled");
    expect(w.coordinator.node(first.node.id)?.status).toBe("running");
    await w.host.release(first.node.id, { ok: true, text: "About 15 days." });
    expect(w.coordinator.node(first.node.id)).toMatchObject({ status: "completed", result: "About 15 days." });
    expect(w.coordinator.node(second.node.id)?.status).toBe("cancelled");
  });

  it("never reuses an answer given before the request was asked: things may have changed since", async () => {
    const w = world();
    sharing(w);
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(first.node.id)?.status).toBe("completed");
    await sleep(2);
    const second = send(w, lead, "gen-2", undefined, builderForLead, ASK);
    w.coordinator.tick(); await flush();
    expect((await settledChild(w, second.node.id)).result).toBe("builder done");
    expect(w.host.runs.filter((run) => run.node.botId === "builder")).toHaveLength(2);
  });

  it.each<[string, (w: World) => void]>([
    ["a different request", (w) => {
      send(w, chief, "gen-1", undefined, builder, ASK);
      send(w, lead, "gen-2", undefined, builderForLead, "How many days would the database migration to the new hosting provider cost, roughly?");
    }],
    ["a request in another currency", (w) => {
      send(w, chief, "gen-1", undefined, builder, "Please calculate the forecast for the next financial year using a budget of $100.");
      send(w, lead, "gen-2", undefined, builderForLead, "Please calculate the forecast for the next financial year using a budget of €100.");
    }],
    ["a request with the opposite comparison", (w) => {
      send(w, chief, "gen-1", undefined, builder, "Please find all the invoices from the previous financial year with an amount >= 100.");
      send(w, lead, "gen-2", undefined, builderForLead, "Please find all the invoices from the previous financial year with an amount <= 100.");
    }],
    ["a requester who may not read the first answer", (w) => {
      w.host.shareAnswer = () => false;
      send(w, chief, "gen-1", undefined, builder, ASK);
      send(w, lead, "gen-2", undefined, builderForLead, ASK);
    }],
    ["a short request, which two conversations can mean two ways", (w) => {
      send(w, chief, "gen-1", undefined, builder, "Any update on this one?");
      send(w, lead, "gen-2", undefined, builderForLead, "Any update on this one?");
    }],
    ["a request asked at another approval level", (w) => {
      w.host.levelOf = (_target, source) => ({ level: source?.botId === "lead" ? "full" : "ask" });
      send(w, chief, "gen-1", undefined, builder, ASK);
      send(w, lead, "gen-2", undefined, builderForLead, ASK);
    }],
    ["a request with another finish line", (w) => {
      send(w, chief, "gen-1", undefined, builder, ASK);
      begun(w, lead, "gen-2");
      w.coordinator.enqueue(lead, "gen-2", undefined, builderForLead, ASK, { doneWhen: "A number of days, with the reason." });
    }],
    ["the requester's own second ask, which may mean to ask again", (w) => {
      send(w, chief, "gen-1", undefined, builder, ASK);
      send(w, chief, "gen-1", undefined, builderForLead, ASKED_AGAIN);
    }],
    ["a request in a room to one outside it", (w) => {
      send(w, chief, "gen-1", undefined, builder, ASK);
      send(w, lead, "gen-2", undefined, inRoom("builder"), ASK);
    }],
    ["a request outside a room to one in it", (w) => {
      send(w, chief, "gen-1", undefined, inRoom("builder"), ASK);
      send(w, lead, "gen-2", undefined, builderForLead, ASK);
    }],
  ])("never joins %s: the bot works on each", async (_name, ask) => {
    const w = world(hold);
    sharing(w);
    ask(w);
    w.coordinator.tick(); await flush();
    expect(w.host.runs.filter((run) => run.node.botId === "builder")).toHaveLength(2);
  });

  it("works on the request itself when the first one ends without an answer", async () => {
    const w = world(hold);
    sharing(w);
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    const second = send(w, lead, "gen-2", undefined, builderForLead, ASK);
    w.coordinator.tick(); await flush();
    await w.host.release(first.node.id, { ok: false, text: "The provider failed." });
    w.coordinator.tick(); await flush();
    await vi.waitFor(() => expect(w.host.runs.map((run) => run.node.id)).toContain(second.node.id), { timeout: 5_000, interval: 50 });
  });

  it("never waits on a request still to be answered in its own conversation, which could only go on after it", async () => {
    const w = world((node) => node.botId === "tester" ? "hold" : undefined);
    sharing(w);
    const first = send(w, chief, "gen-1", undefined, builder, ASK);
    w.coordinator.tick();
    const check = send(w, builder, "gen-1", first.node.id, tester, "Check the database size for the estimate.").node;
    await flush();
    expect(w.coordinator.node(first.node.id)?.status).toBe("waiting");
    const second = send(w, lead, "gen-2", undefined, builder, ASK);
    w.coordinator.tick(); await flush();
    expect(w.host.runs.map((run) => run.node.id)).toContain(second.node.id);
    await w.host.release(check.id, { ok: true, text: "About 40 GB." });
    await vi.waitFor(() => {
      w.coordinator.tick();
      expect(w.coordinator.node(first.node.id)?.status).toBe("completed");
    }, { timeout: 5_000, interval: 50 });
  });
});

describe("RuntimeCoordinator: the run adapter", () => {
  it("parks a turn that ends on NEEDS INPUT, takes the person's answer, and carries it into the next turn", async () => {
    let turns = 0;
    const w = world((node) => node.botId === "builder" && turns++ === 0 ? { ok: true, text: "Did the first half.\nneeds input: Which account should I use?" } : undefined);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    expect(w.host.parks).toHaveLength(1);
    expect(w.host.parks[0]).toMatchObject({ node: { id: node.id, status: "waiting" }, question: "Which account should I use?" });
    expect(w.coordinator.node(node.id)?.status).toBe("waiting");
    expect(w.coordinator.liveEdges()).toEqual([{ sourceBotId: "chief", targetBotId: "builder", state: "running", threadId: "builder-work" }]);
    expect(w.host.reports).toHaveLength(0);
    expect(w.coordinator.answer("tester-work", "no one is parked here")).toBe(false);
    expect(w.coordinator.answer("builder-work", "Use the staging account")).toBe(true);
    expect(w.coordinator.answer("builder-work", "again")).toBe(false);
    expect(w.coordinator.node(node.id)?.status).toBe("queued");
    w.coordinator.tick();
    expect(w.host.runs).toHaveLength(2);
    const next = w.host.runs[1]!.text;
    expect(next).toContain(ENVELOPE_MARK);
    expect(next).toContain('The person answered: "Use the staging account".');
    await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", result: "builder done" });
  });

  it("completes a turn whose NEEDS INPUT line says there is nothing to ask, and reports it once", async () => {
    const w = world((node) => node.botId === "builder" ? { ok: true, text: "Imported all 8 guides.\nNEEDS INPUT: 无" } : undefined);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Import the guides");
    w.coordinator.tick(); await flush();
    w.coordinator.tick(); await flush();
    expect(w.host.parks).toHaveLength(0);
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", result: "Imported all 8 guides.\nNEEDS INPUT: 无" });
    expect(w.host.runs.filter(run => run.node.id === node.id)).toHaveLength(1);
    expect(w.host.reports).toHaveLength(1);
    expect(w.host.reports[0]).toMatchObject({ child: { id: node.id, status: "completed" } });
  });

  it("resumes the requester with a teammate's NEEDS INPUT question while its other teammate still works", async () => {
    let asked = false;
    const w = world((node) => {
      if (node.botId === "tester") return "hold";
      if (node.botId !== "builder" || asked) return undefined;
      asked = true;
      return { ok: true, text: "Did the first half.\nNEEDS INPUT: Which region should I deploy to?" };
    });
    const { node: built } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: tested } = send(w, chief, "gen-1", undefined, tester, "Test it");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    w.coordinator.tick(); await flush();
    const resumes = w.host.runs.filter(run => run.node.id === "gen-1");
    expect(resumes.map(run => run.resumed)).toEqual([true]);
    expect(resumes[0]!.text).toMatch(/^A teammate you are waiting on stopped on a question for Milind or for you; the rest of your requests are still open/);
    expect(resumes[0]!.text).toContain(`\n\n[From @builder (bot) · question on assignment ${built.id}: waiting on Milind · information only]\nIt asks Milind: "Which region should I deploy to?".`);
    expect(w.coordinator.node("gen-1")?.status).toBe("waiting");
    expect(w.coordinator.node(tested.id)?.status).toBe("running");
  });

  it("reads a provider failure as a failed turn, and a stop as stopped", async () => {
    const w = world((node) => node.botId === "builder" ? { ok: false, text: "Provider exited" } : "hold");
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "failed", result: "Provider exited" });
    expect(w.host.reports[0]).toMatchObject({ child: { id: node.id, status: "failed" } });
    const { node: held } = send(w, chief, "gen-1", undefined, tester, "Test it");
    w.coordinator.tick();
    expect(w.host.held.has(held.id)).toBe(true);
    w.coordinator.cancelDirect("tester-work", "The source conversation was deleted");
    expect(w.host.runs[1]!.signal.aborted).toBe(true);
    await flush();
    expect(w.host.held.has(held.id)).toBe(false);
    expect(w.coordinator.node(held.id)).toMatchObject({ status: "cancelled", result: "The source conversation was deleted" });
  });

  it("progress() keeps a slow turn out of the runtime's stall window", async () => {
    const w = world(hold, { turnStallMs: 40 });
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    await sleep(60);
    w.coordinator.progress("builder-work");
    w.coordinator.tick();
    expect(w.coordinator.node(node.id)?.status).toBe("running");
    await sleep(60);
    w.coordinator.tick();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "failed", result: expect.stringContaining("no activity") });
    await flush();
    expect(w.host.held.has(node.id)).toBe(false);
  });
});

describe("RuntimeCoordinator: stops", () => {
  it("cancelRoom stops every open request in the room (or one of its threads), failed when the harness says so", async () => {
    const w = world(hold);
    const { node: b } = send(w, chief, "gen-1", undefined, inRoom("builder"), "Build it", { batchKey: "call-1" });
    const { node: t } = send(w, chief, "gen-1", undefined, inRoom("tester"), "Build it", { batchKey: "call-1" });
    const { node: other } = send(w, chief, "gen-1", undefined, inRoom("scout", "g1", "room-2"), "Scout it");
    w.coordinator.tick();
    expect(w.coordinator.node(b.id)?.status).toBe("running");
    expect(w.coordinator.node(t.id)?.status).toBe("queued");
    w.coordinator.cancelRoom("g1", "room-1", "Provider reloaded", "failed");
    expect(w.coordinator.node(b.id)).toMatchObject({ status: "failed", result: "Provider reloaded" });
    expect(w.coordinator.node(t.id)).toMatchObject({ status: "failed", result: "Provider reloaded" });
    expect(w.coordinator.node(other.id)?.status).not.toBe("failed");
    w.coordinator.cancelRoom("g1");
    expect(w.coordinator.node(other.id)).toMatchObject({ status: "cancelled", result: "Stopped by user" });
    expect(w.coordinator.node("gen-1")?.status).toBe("source");
    await flush();
    expect(w.host.reports.map(r => r.child.id).sort()).toEqual([b.id, other.id, t.id].sort());
  });

  it("stopAwaitingDirect stops the requester and everything it handed out: what never started, and a teammate at work", async () => {
    const w = world(hold);
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: t } = send(w, chief, "gen-1", undefined, tester, "Test it");
    w.host.busyAnswer = node => node.botId === "tester";
    w.coordinator.tick();
    expect(w.coordinator.node(b.id)?.status).toBe("running");
    expect(w.coordinator.node(t.id)?.status).toBe("queued");
    expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id).sort()).toEqual([b.id, t.id].sort());
    expect(w.coordinator.assignerOf("builder-work")?.id).toBe("gen-1");
    w.coordinator.stopAwaitingDirect("chief-chat");
    expect(w.coordinator.node(t.id)).toMatchObject({ status: "cancelled", result: "Stopped before it started" });
    expect(w.coordinator.node(b.id)).toMatchObject({ status: "cancelled", result: "Stopped with the request it was for", reported: true });
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "cancelled", result: "Stopped by user" });
    expect(w.host.runs[0]!.signal.aborted).toBe(true);
    expect(w.coordinator.outstandingDirect("chief-chat")).toEqual([]);
    expect(w.coordinator.assignerOf("builder-work")).toBeUndefined();
    expect(w.coordinator.active()).toEqual([]);
  });
});

describe("RuntimeCoordinator: a Stop's cause reaches the close of each thread it ended", () => {
  /** The host's close of hand-off threads, fed by the coordinator's reports as they happen: the due time it gives each thread. */
  const closing = (w: World, openers: Record<string, string> = {}) => {
    const tasks = new Map<string, TaskRecord>();
    const record = (botId: string, threadId: string) => {
      const key = `${botId}/${threadId}`;
      if (!tasks.has(key)) tasks.set(key, { threadId, title: "Work", unread: true, openedBy: { botId: openers[botId] ?? "chief", name: "Opener", threadId: "chief-chat", at: 0, oneShot: true } } as TaskRecord);
      return tasks.get(key)!;
    };
    const close = createHandedClose({
      store: {
        bots: [], bot: () => undefined, botByThread: () => undefined, onChange: () => () => {},
        taskByThread: (botId: string, threadId: string) => record(botId, threadId),
        setTaskOpenedBy: (botId: string, threadId: string, openedBy: TaskRecord["openedBy"]) => { record(botId, threadId).openedBy = openedBy; return null; },
        setTaskClosedBy: () => null, patchTask: () => null,
      } as unknown as HandedCloseDeps["store"],
      working: () => false, waitArmed: () => false, node: (id) => w.coordinator.node(id), now: () => 1_000,
    });
    const report = w.host.report.bind(w.host);
    w.host.report = (child, parent) => { report(child, parent); if (parent) close.ended(child, parent, false); };
    return { closesAt: (address: RoomAddress) => record(address.botId, address.threadId).openedBy?.closesAt, dispose: () => close.dispose() };
  };

  it("gives work that never started the person's hour, and closes it at once for a system stop", () => {
    for (const [cause, due] of [[undefined, 1_000 + STOP_GRACE_MS], [SYSTEM_STOP.bot, 1_000]] as const) {
      const w = world(hold);
      const close = closing(w);
      const { node: t } = send(w, chief, "gen-1", undefined, tester, "Test it");
      w.host.busyAnswer = node => node.botId === "tester";
      w.coordinator.tick();
      w.coordinator.stopAwaitingDirect("chief-chat", cause);
      expect(w.coordinator.node(t.id)).toMatchObject({ status: "cancelled", result: "Stopped before it started" });
      expect(close.closesAt(tester)).toBe(due);
      close.dispose();
    }
  });

  it("gives work handed on twice the person's hour, the stop read up the line as each report comes", () => {
    for (const [cause, due] of [[undefined, 1_000 + STOP_GRACE_MS], [SYSTEM_STOP.bot, 1_000]] as const) {
      const w = world(hold);
      const close = closing(w, { tester: "builder" });
      const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
      w.coordinator.tick();
      const { node: t } = send(w, builder, "gen-1", b.id, tester, "Test it");
      w.host.busyAnswer = node => node.botId === "tester";
      w.coordinator.tick();
      expect(w.coordinator.node(t.id)?.status).toBe("queued");
      w.coordinator.stopAwaitingDirect("chief-chat", cause);
      expect(w.coordinator.node(t.id)).toMatchObject({ status: "cancelled", result: "Stopped with the request it was for" });
      expect(close.closesAt(builder)).toBe(due);
      expect(close.closesAt(tester)).toBe(due);
      close.dispose();
    }
  });

  it("gives work a restart left to resume the person's hour, and closes it at once for a system stop", async () => {
    for (const [cause, due] of [[undefined, 1_000 + STOP_GRACE_MS], [SYSTEM_STOP.bot, 1_000]] as const) {
      const dir = mkdtempSync(join(tmpdir(), "runtime-coordinator-"));
      try {
        const before = world(hold, {}, dir);
        const { node } = send(before, chief, "gen-1", undefined, builder, "Build it");
        before.coordinator.tick();
        before.coordinator.close();
        const after = world(undefined, {}, dir);
        const close = closing(after);
        expect(after.coordinator.node(node.id)).toMatchObject({ status: "queued", restart: "rerun" });
        after.coordinator.stopAwaitingDirect("chief-chat", cause);
        expect(after.coordinator.node(node.id)).toMatchObject({ status: "cancelled", result: "Stopped before it resumed" });
        expect(close.closesAt(builder)).toBe(due);
        close.dispose();
        after.coordinator.close();
      } finally { await removeTempDir(dir); }
    }
  });
  it("gives what a stopped hand-off handed on the person's hour, leaves the rest of its thread's queue alone, and closes it at once for a system stop", async () => {
    for (const [stop, due] of [["person", 1_000 + STOP_GRACE_MS], ["system", 1_000]] as const) {
      const w = world(hold);
      const close = closing(w, { tester: "builder" });
      const { node: a } = send(w, chief, "gen-1", undefined, builder, "Build it");
      const { node: c } = send(w, { botId: "scout", threadId: "scout-chat" }, "gen-2", undefined, builder, "Build the other one");
      w.coordinator.tick();
      const { node: b } = send(w, builder, "gen-1", a.id, tester, "Test it");
      w.host.busyAnswer = node => node.botId === "tester";
      w.coordinator.tick();
      expect(w.coordinator.node(a.id)?.status).toBe("running");
      expect(w.coordinator.node(b.id)?.status).toBe("queued");
      expect(w.coordinator.node(c.id)?.status).toBe("queued");
      // Like the real host: the aborted turn stops its teammate's whole thread, with no cause of its own.
      const run = w.host.runs.find(r => r.node.id === a.id)!;
      run.signal.addEventListener("abort", () => w.coordinator.stopAwaitingDirect(run.node.threadId), { once: true });
      if (stop === "person") expect(w.coordinator.stopHandoff(a.id)).toBe("stopped");
      else w.coordinator.cancelDirect("builder-work", SYSTEM_STOP.bot);
      await flush();
      expect(w.coordinator.node(b.id)).toMatchObject({ status: "cancelled", result: "Stopped with the request it was for" });
      expect(close.closesAt(builder)).toBe(due);
      expect(close.closesAt(tester)).toBe(due);
      if (stop === "person") {
        expect(w.coordinator.node(c.id)?.status).toBe("queued");
        expect(w.host.reports.map(r => r.child.id)).not.toContain(c.id);
      }
      close.dispose();
    }
  });
});

describe("RuntimeCoordinator: the person stops one hand-off", () => {
  const holdAll: Script = () => "hold";

  it("ends that teammate's work and what it handed on, aborts its turn, and leaves its siblings and requester going", async () => {
    const w = world(holdAll);
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: t } = send(w, chief, "gen-1", undefined, tester, "Test it");
    w.coordinator.tick();
    const { node: deeper } = w.coordinator.enqueue(builder, "gen-1", b.id, { botId: "scout", threadId: "scout-work" }, "Find the spec", {});
    expect(w.coordinator.node(deeper.id)).toMatchObject({ parentId: b.id, botId: "scout" });

    expect(w.coordinator.stopHandoff(b.id)).toBe("stopped");
    expect(w.coordinator.node(b.id)).toMatchObject({ status: "cancelled", result: "Stopped by user" });
    expect(w.coordinator.node(deeper.id)?.status).toBe("cancelled");
    expect(w.host.runs.find(r => r.node.id === b.id)!.signal.aborted).toBe(true);
    expect(w.coordinator.node(t.id)?.status).toBe("running");
    expect(w.host.runs.find(r => r.node.id === t.id)!.signal.aborted).toBe(false);
    expect(w.coordinator.node("gen-1")?.status).toBe("source");
    await flush();
    expect(w.host.reports.map(r => r.child.id)).toContain(b.id);
  });

  it("lets the requester go on with what it has once its other work is back", async () => {
    const w = world(holdAll);
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    ended(w, "gen-1");
    expect(w.coordinator.stopHandoff(b.id)).toBe("stopped");
    await flush();
    w.coordinator.tick();
    const resume = w.host.runs.find(r => r.node.id === "gen-1")!;
    expect(resume.resumed).toBe(true);
    expect(resume.text).toContain(`report on assignment ${b.id}`);
  });

  it("stops a hand-off that has not started yet", () => {
    const w = world(holdAll);
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    expect(w.coordinator.stopHandoff(b.id)).toBe("stopped");
    expect(w.coordinator.node(b.id)?.status).toBe("cancelled");
    w.coordinator.tick();
    expect(w.host.runs.filter(r => r.node.id === b.id)).toEqual([]);
  });

  it("is remembered as the person's stop for that request", () => {
    const w = world(holdAll);
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    w.coordinator.stopHandoff(b.id);
    expect(() => send(w, chief, "gen-1", undefined, builder, "Build it after all", { rework: true })).toThrow("The person stopped this teammate's work on this request.");
    expect(send(w, chief, "gen-1", undefined, tester, "Test it").node).toMatchObject({ botId: "tester", status: "queued" });
  });

  it("answers ended for work already over, and nothing for a person's own turn or an unknown id", async () => {
    const w = world();
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    await flush();
    expect(w.coordinator.node(b.id)?.status).toBe("completed");
    expect(w.coordinator.stopHandoff(b.id)).toBe("ended");
    expect(w.coordinator.node(b.id)?.status).toBe("completed");
    expect(w.coordinator.stopHandoff("gen-1")).toBeUndefined();
    expect(w.coordinator.node("gen-1")?.status).not.toBe("cancelled");
    expect(w.coordinator.stopHandoff("as_missing")).toBeUndefined();
  });
});

describe("RuntimeCoordinator: one stopped hand-off, and the rest of its teammate's work", () => {
  const holdAll: Script = () => "hold";
  const asker: RoomAddress = { botId: "tester", threadId: "tester-chat" };
  /** Like the real host: an aborted teammate turn stops that teammate's whole thread, with no cause of its own. */
  const hostStopsThreadOnAbort = (w: World, id: string) => {
    const run = w.host.runs.find(r => r.node.id === id)!;
    run.signal.addEventListener("abort", () => w.coordinator.stopAwaitingDirect(run.node.threadId), { once: true });
  };

  it("leaves another request queued in the same teammate thread to run to the end", async () => {
    const w = world(holdAll);
    const { node: first } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: second } = send(w, asker, "gen-2", undefined, builder, "Build the other one");
    w.coordinator.tick();
    expect(w.coordinator.node(first.id)?.status).toBe("running");
    expect(w.coordinator.node(second.id)?.status).toBe("queued");
    hostStopsThreadOnAbort(w, first.id);

    expect(w.coordinator.stopHandoff(first.id)).toBe("stopped");
    expect(w.coordinator.node(first.id)?.status).toBe("cancelled");
    expect(w.coordinator.node(second.id)?.status).not.toBe("cancelled");
    await flush();
    w.coordinator.tick();
    expect(w.coordinator.node(second.id)?.status).toBe("running");
    await w.host.release(second.id, { ok: true, text: "built the other one" });
    expect(w.coordinator.node(second.id)).toMatchObject({ status: "completed", result: "built the other one" });
    expect(w.coordinator.node("gen-2")?.status).not.toBe("cancelled");
  });

  it("leaves the card another request in that thread waits on open, which a stop of the whole thread closes", async () => {
    const w = world(node => node.text === "Build it"
      ? { ok: true, text: "Please connect GitHub.", evidence: { toolCalls: 2 }, cards: { question: "connect GitHub", ids: ["msg-c1"] } } : "hold");
    const { node: parked } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(parked.id)).toMatchObject({ status: "waiting", cards: ["msg-c1"] });
    const { node: second } = send(w, asker, "gen-2", undefined, builder, "Build the other one");
    w.coordinator.tick();
    expect(w.coordinator.node(second.id)?.status).toBe("running");
    const closed: string[][] = [];
    w.host.runs.find(r => r.node.id === second.id)!.signal.addEventListener("abort", () => closed.push([...cardsToStop(w.coordinator, builder.threadId)]), { once: true });
    hostStopsThreadOnAbort(w, second.id);

    expect(w.coordinator.stopHandoff(second.id)).toBe("stopped");
    expect(closed).toEqual([[]]);
    expect(w.coordinator.node(parked.id)).toMatchObject({ status: "waiting", cards: ["msg-c1"] });
    expect([...cardsToStop(w.coordinator, builder.threadId)]).toEqual(["msg-c1"]);
  });

  it("holds only against the request it stopped, never another open request in the same words", () => {
    const w = world(holdAll);
    const { node: first } = send(w, chief, "gen-1", undefined, builder, "Build it");
    begun(w, asker, "gen-2");
    w.coordinator.tick();
    expect(w.coordinator.node("gen-1")?.text).toBe(w.coordinator.node("gen-2")?.text);
    w.coordinator.stopHandoff(first.id);
    expect(send(w, asker, "gen-2", undefined, { botId: "builder", threadId: "builder-other" }, "Build it").node).toMatchObject({ botId: "builder", status: "queued" });
  });

  it("holds through that request's own hand-offs, and lets a request the person makes after it through", () => {
    const w = world(holdAll);
    const { node: first } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: t } = send(w, chief, "gen-1", undefined, tester, "Test it");
    w.coordinator.tick();
    w.coordinator.stopHandoff(first.id);
    expect(() => w.coordinator.enqueue(tester, "gen-1", t.id, { botId: "builder", threadId: "builder-other" }, "Build it for the tests", {}))
      .toThrow("The person stopped this teammate's work on this request.");
    expect(send(w, { botId: "chief", threadId: "chief-2" }, "gen-3", undefined, builder, "Build it").node).toMatchObject({ botId: "builder" });
  });

  it("is forgotten after a day", () => {
    let now = 1_000_000;
    const host = fakeHost(holdAll);
    const w: World = { host, coordinator: new RuntimeCoordinator({ dataDir: ":memory:", host, now: () => now, log: () => {} }), logs: [] };
    const { node: first } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    w.coordinator.stopHandoff(first.id);
    now += 24 * 60 * 60_000;
    expect(() => send(w, chief, "gen-1", undefined, builder, "Build it again", { rework: true })).toThrow(/stopped this teammate's work/);
    now += 1;
    expect(send(w, chief, "gen-1", undefined, builder, "Build it again", { rework: true }).node).toMatchObject({ botId: "builder" });
  });

  const routineRun = (w: World, generation: string, runId: string) => w.coordinator.beginTurn({ id: generation, address: chief, brief: "Nightly export",
    level: "ask", opener: { requester: { kind: "routine_run", runId, botId: "chief", threadId: "chief-chat" }, origin: { kind: "routine", source: "routine", ref: "nightly" } } });

  it("holds for a routine run, which has no person's words: that run does not hand the teammate the work again", () => {
    const w = world(holdAll);
    routineRun(w, "gen-run", "run-1");
    const { node } = w.coordinator.enqueue(chief, "gen-run", undefined, builder, "Export", {});
    w.coordinator.tick();
    expect(w.coordinator.stopHandoff(node.id)).toBe("stopped");
    expect(() => w.coordinator.enqueue(chief, "gen-run", undefined, builder, "Export", { rework: true }))
      .toThrow("The person stopped this teammate's work on this request.");
    expect(() => w.coordinator.enqueue(chief, "gen-run", undefined, { botId: "builder", threadId: "builder-other" }, "Export it another way", {}))
      .toThrow("The person stopped this teammate's work on this request.");
  });

  it("lets the routine's next run hand the same teammate work", () => {
    const w = world(holdAll);
    routineRun(w, "gen-run", "run-1");
    const { node } = w.coordinator.enqueue(chief, "gen-run", undefined, builder, "Export", {});
    w.coordinator.tick();
    w.coordinator.stopHandoff(node.id);
    w.coordinator.endTurn("gen-run", { ok: true, text: "" });
    routineRun(w, "gen-run-2", "run-2");
    expect(w.coordinator.enqueue(chief, "gen-run-2", undefined, builder, "Export", {}).node).toMatchObject({ botId: "builder", status: "queued" });
  });
});

describe("RuntimeCoordinator: a stop the person made is remembered", () => {
  const tick = () => sleep(2);

  it("keeps the work it stopped from coming back from that request, until the person asks again", async () => {
    const w = world(hold);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    begun(w, { botId: "tester", threadId: "tester-chat" }, "gen-2");
    begun(w, { botId: "tester", threadId: "tester-other" }, "gen-4", "Order more paper", { origin: { kind: "user", request: "Order more paper" } });
    w.coordinator.tick();
    await tick();
    w.coordinator.stopAwaitingDirect("builder-work");
    expect(w.coordinator.node(node.id)?.status).toBe("cancelled");
    await tick();
    // The request that handed it out, in other words, and another conversation on the same line of the person's: refused.
    expect(() => send(w, chief, "gen-1", undefined, builder, "Please build the CSV export after all")).toThrow("The person stopped this teammate's work on this request.");
    expect(() => send(w, { botId: "tester", threadId: "tester-chat" }, "gen-2", undefined, builder, "Build it for me")).toThrow(/stopped this teammate's work/);
    expect(w.coordinator.children("gen-2")).toEqual([]);
    // Another request of the person's, other teammates, and the person asking again after the stop, go through.
    expect(send(w, { botId: "tester", threadId: "tester-other" }, "gen-4", undefined, builder, "Order the paper").node).toMatchObject({ botId: "builder" });
    expect(send(w, chief, "gen-1", undefined, tester, "Test it").node).toMatchObject({ botId: "tester", status: "queued" });
    expect(send(w, { botId: "chief", threadId: "chief-2" }, "gen-3", undefined, builder, "Build it").node).toMatchObject({ botId: "builder", status: "queued" });
  });

  it("remembers every bot the stop ended, and nothing for a stop with another cause or work no person asked for", async () => {
    const w = world(hold);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    begun(w, inRoom("other"), "gen-room");
    await tick();
    w.coordinator.stopAwaitingDirect("chief-chat");
    expect(w.coordinator.node(node.id)?.status).toBe("cancelled");
    await tick();
    expect(() => send(w, inRoom("other"), "gen-room", undefined, builder, "Build it")).toThrow(/stopped this teammate's work/);
    expect(() => send(w, inRoom("other"), "gen-room", undefined, chief, "Ship it")).toThrow(/stopped this teammate's work/);

    const h = world(hold);
    const first = send(h, chief, "gen-1", undefined, builder, "Build it");
    h.coordinator.tick();
    await tick();
    h.coordinator.stopAwaitingDirect("builder-work", "Turn interrupted — provider settings changed");
    expect(h.coordinator.node(first.node.id)?.status).toBe("cancelled");
    expect(send(h, chief, "gen-1", undefined, builder, "Build it again").node).toMatchObject({ botId: "builder" });

    const r = world(hold);
    r.coordinator.beginTurn({ id: "gen-run", address: chief, brief: "Nightly export", level: "ask",
      opener: { requester: { kind: "routine_run", runId: "run-1", botId: "chief", threadId: "chief-chat" }, origin: { kind: "routine", source: "routine", ref: "nightly" } } });
    const nightly = r.coordinator.enqueue(chief, "gen-run", undefined, builder, "Export", {});
    r.coordinator.tick();
    await tick();
    r.coordinator.stopAwaitingDirect("builder-work");
    expect(r.coordinator.node(nightly.node.id)?.status).toBe("cancelled");
    expect(r.coordinator.enqueue(chief, "gen-run", undefined, builder, "Export again", {}).node).toMatchObject({ botId: "builder" });
  });
});

// From a bug report: the chief of staff handed a long job to a teammate, then sent it a one-way follow-up, which queued
// behind the running job. The system then cut the teammate's running step (a waiting message went first), which ended
// the job, and the teammate's own thread stopping with it (the host's abort handler) was remembered as the person's stop:
// handing the job out again was refused until the person asked again, though the person never stopped anything.
describe("RuntimeCoordinator: a stop the system made is never remembered as the person's", () => {
  const tick = () => sleep(2);
  /** Like the host: a teammate's coordinated turn that is aborted stops its own thread, with no reason of its own. */
  const stopsItsThread = (w: World) => {
    for (const run of w.host.runs) run.signal.addEventListener("abort", () => w.coordinator.stopAwaitingDirect(run.node.threadId), { once: true });
  };
  const handedOut = async () => {
    const w = world(hold);
    const { node: work } = send(w, chief, "gen-1", undefined, builder, "Plan the pricing feature");
    w.coordinator.tick();
    await tick();
    const { node: followUp } = w.coordinator.enqueue(chief, "gen-1", undefined, builder, "Also cover the trial page", { mode: "notify", reply: "none" });
    w.coordinator.tick();
    stopsItsThread(w);
    return { w, work, followUp };
  };

  it("keeps a one-way follow-up queued behind the running work, without touching that work", async () => {
    const { w, work, followUp } = await handedOut();
    expect(w.coordinator.node(work.id)?.status).toBe("running");
    expect(w.coordinator.node(followUp.id)?.status).toBe("queued");
    expect(w.host.runs.filter(r => r.node.botId === "builder")).toHaveLength(1);
    expect(w.host.runs[0]!.signal.aborted).toBe(false);
  });

  it.each([
    ["the teammate's step cut so a waiting message goes first", (w: World) => w.coordinator.stopAwaitingDirect("builder-work", "Stopped after 9 min so a waiting message could go first")],
    ["the teammate's thread cut by a routine restart", (w: World) => w.coordinator.cancelDirect("builder-work", "The routine restarted")],
  ])("lets the work be handed out again after %s", async (_, stop) => {
    const { w, work, followUp } = await handedOut();
    stop(w);
    expect(w.coordinator.node(work.id)?.status).toBe("cancelled");
    expect(w.coordinator.node(followUp.id)?.status).toBe("cancelled");
    await tick();
    expect(send(w, chief, "gen-1", undefined, builder, "Plan the pricing feature", { rework: true }).node).toMatchObject({ botId: "builder", status: "queued" });
  });

  it("never takes a coordinated turn's own abort, with no stop under way, for the person's stop", async () => {
    const { w, work, followUp } = await handedOut();
    w.coordinator.stopAwaitingDirect("builder-work", TURN_CUT);
    expect(w.coordinator.node(work.id)).toMatchObject({ status: "cancelled", outcomeDetail: TURN_CUT });
    expect(w.coordinator.node(followUp.id)?.status).toBe("cancelled");
    expect(w.coordinator.node(followUp.id)?.outcomeDetail).not.toBe("Stopped by user");
    await tick();
    expect(send(w, chief, "gen-1", undefined, builder, "Plan the pricing feature", { rework: true }).node).toMatchObject({ botId: "builder", status: "queued" });
  });

  it("takes a coordinated turn's own abort within the person's Stop of one hand-off as that stop, sparing the rest of the queue", async () => {
    const w = world(hold);
    const { node: first } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: second } = send(w, { botId: "scout", threadId: "scout-chat" }, "gen-2", undefined, builder, "Build the other one");
    w.coordinator.tick();
    await tick();
    const run = w.host.runs.find(r => r.node.id === first.id)!;
    run.signal.addEventListener("abort", () => w.coordinator.stopAwaitingDirect(run.node.threadId, TURN_CUT), { once: true });
    expect(w.coordinator.stopHandoff(first.id)).toBe("stopped");
    expect(w.coordinator.node(first.id)).toMatchObject({ status: "cancelled", outcomeDetail: "Stopped by user" });
    expect(w.coordinator.node(second.id)?.status).not.toBe("cancelled");
  });

  it("still remembers the person's own stop of that work, with the same follow-up queued", async () => {
    const { w, work } = await handedOut();
    w.coordinator.stopAwaitingDirect("builder-work");
    expect(w.coordinator.node(work.id)?.status).toBe("cancelled");
    await tick();
    expect(() => send(w, chief, "gen-1", undefined, builder, "Plan the pricing feature", { rework: true })).toThrow("The person stopped this teammate's work on this request.");
  });
});

describe("RuntimeCoordinator: read models", () => {
  it("keeps a delegated thread visible through a stalled turn and resumes it once", async () => {
    const w = world(hold);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    w.coordinator.endTurn("gen-1", { ok: false, stalled: true, text: "Stopped" });
    expect(w.coordinator.awaitingTeammateThreads().has(chief.threadId)).toBe(true);
    await w.host.release(node.id, { ok: true, text: "Built" });
    w.coordinator.tick();
    await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", executions: 2 });
    expect(w.coordinator.awaitingTeammateThreads().has(chief.threadId)).toBe(false);
  });

  it("awaitingTeammateThreads answers, for every thread at once, what outstandingDirect and the parked roots answer per thread", async () => {
    const w = world(hold);
    const threads = ["chief-chat", "builder-work", "tester-work", "room-1", "ops-work", "elsewhere"];
    const perThread = (threadId: string) => w.coordinator.outstandingDirect(threadId).length > 0 || w.coordinator.active().some((n) =>
      !n.parentId && !n.groupId && n.threadId === threadId && (n.status === "resume" || (n.status === "waiting" && n.question === undefined && !n.cards?.length)));
    const agree = () => expect(w.coordinator.awaitingTeammateThreads()).toEqual(new Set(threads.filter(perThread)));
    agree();
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    send(w, chief, "gen-1", undefined, inRoom("scout"), "Scout it");
    w.coordinator.enqueue(chief, "gen-1", undefined, { botId: "ops", threadId: "ops-work" }, "FYI", { mode: "notify" });
    agree();
    w.coordinator.tick();
    agree();
    expect(w.coordinator.awaitingTeammateThreads()).toEqual(new Set(["chief-chat"]));
    ended(w, "gen-1");
    agree();
    await w.host.release(b.id, { ok: true, text: "built" });
    agree();
    w.coordinator.beginTurn({ id: "gen-2", address: tester, brief: "Ask", level: "ask", origin: userOrigin });
    w.coordinator.endTurn("gen-2", { ok: true, text: "", cards: { question: "Which account?", ids: ["msg-1"] } });
    agree();
    expect(w.coordinator.awaitingTeammateThreads().has("tester-work")).toBe(false);
  });

  it("activeDirect, assignerOf, outstandingDirect and liveEdges follow the tree", async () => {
    const w = world(hold);
    expect(w.coordinator.activeDirect("builder-work")).toBe(false);
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: r } = send(w, chief, "gen-1", undefined, inRoom("scout"), "Scout it");
    // The close_thread guard must see queued work before a dispatch tick.
    expect(w.coordinator.node(b.id)?.status).toBe("queued");
    expect(w.coordinator.activeDirect("builder-work")).toBe(true);
    expect(w.host.runs).toHaveLength(0);
    w.coordinator.tick();
    expect(w.coordinator.activeDirect("builder-work")).toBe(true);
    expect(w.coordinator.activeDirect("chief-chat")).toBe(true);
    expect(w.coordinator.activeDirect("room-1")).toBe(false);
    expect(w.coordinator.assignerOf("builder-work")).toMatchObject({ id: "gen-1", status: "source" });
    expect(w.coordinator.assignerOf("chief-chat")).toBeUndefined();
    expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id).sort()).toEqual([b.id, r.id].sort());
    expect(w.coordinator.outstandingDirect("builder-work")).toEqual([]);
    expect(w.coordinator.liveEdges()).toEqual([
      { sourceBotId: "chief", targetBotId: "builder", state: "running", threadId: "builder-work" },
      { sourceBotId: "chief", targetBotId: "scout", state: "running", threadId: "room-1", groupId: "g1" },
    ]);
    await flush();
    expect(w.coordinator.node(r.id)?.status).toBe("completed");
    expect(w.coordinator.liveEdges()).toEqual([{ sourceBotId: "chief", targetBotId: "builder", state: "running", threadId: "builder-work" }]);
    const { node: t } = send(w, builder, "gen-1", b.id, tester, "Test it");
    w.host.busyAnswer = node => node.id === t.id;
    w.coordinator.tick();
    expect(w.coordinator.liveEdges()).toEqual([
      { sourceBotId: "chief", targetBotId: "builder", state: "running", threadId: "builder-work" },
      { sourceBotId: "builder", targetBotId: "tester", state: "queued", threadId: "tester-work" },
    ]);
    await w.host.release(b.id, { ok: true, text: "done" });
    expect(w.coordinator.node(b.id)?.status).toBe("waiting");
    expect(w.coordinator.liveEdges()).toEqual([
      { sourceBotId: "chief", targetBotId: "builder", state: "running", threadId: "builder-work" },
      { sourceBotId: "builder", targetBotId: "tester", state: "queued", threadId: "tester-work" },
    ]);
    expect(w.coordinator.activeDirect("builder-work")).toBe(true);
    expect(w.coordinator.assignerOf("tester-work")).toMatchObject({ id: b.id, status: "waiting" });
  });

  it("job reads the work a conversation holds: its roots since a time, or the assignment running in it, with everything under each", async () => {
    let now = 1_000;
    const host = fakeHost(hold);
    const coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host, now: () => now });
    const w: World = { host, coordinator, logs: [] };
    begun(w, chief, "gen-0", "Say hello");
    ended(w, "gen-0");
    now = 2_000;
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: n } = send(w, chief, "gen-1", undefined, tester, "FYI: release Friday", {});
    coordinator.tick();
    const { node: t } = send(w, builder, "gen-1", b.id, { botId: "tester", threadId: "tester-review" }, "Review it");
    begun(w, { botId: "other", threadId: "other-chat" }, "gen-x", "Unrelated");
    const ids = (job: { rows: Array<{ id: string }> }) => job.rows.map((row) => row.id);
    expect(coordinator.job("chief-chat", 1_500)).toEqual({ scopes: ["gen-1"], rows: expect.any(Array) });
    expect(ids(coordinator.job("chief-chat", 1_500))).toEqual(["gen-1", b.id, n.id, t.id]);
    expect(coordinator.job("chief-chat", 0).scopes).toEqual(["gen-0", "gen-1"]);
    expect(coordinator.job("builder-work", 0, "builder")).toMatchObject({ scopes: [b.id] });
    expect(ids(coordinator.job("builder-work", 0, "builder"))).toEqual([b.id, t.id]);
    expect(coordinator.job("builder-work", 0).scopes).toEqual([]);
    expect(coordinator.job("nobody-chat", 0)).toEqual({ scopes: [], rows: [] });
    await host.release(b.id, { ok: true, text: "built" });
  });

  it("job keeps rows in the order they were made, so a rework after the clock stepped back still replaces the failure", async () => {
    let now = 2_000;
    let ok = false;
    const host = fakeHost(node => node.botId === "builder" ? { ok, text: ok ? "built" : "no" } : undefined);
    const coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host, now: () => now });
    const w: World = { host, coordinator, logs: [] };
    const { node: first } = send(w, chief, "gen-1", undefined, builder, "Build it");
    coordinator.tick(); await flush();
    expect(coordinator.node(first.id)?.status).toBe("failed");
    now = 1_000; ok = true;
    const { node: again } = send(w, chief, "gen-1", undefined, builder, "Build it", { rework: true });
    coordinator.tick(); await flush();
    const { scopes, rows } = coordinator.job("chief-chat", 0);
    expect(rows.map((row) => row.id)).toEqual(["gen-1", first.id, again.id]);
    expect(jobView({ threadId: "chief-chat", scope: "job", since: 0, now, scopes, rows, conversation: { kind: "bot", busy: false, queued: 0 },
      activityOf: () => undefined, nameOf: () => undefined, titleOf: () => undefined, visible: () => true,
    }).delegatedWork).toEqual({ outcome: "satisfied", failed: [] });
  });

  it("job in a room: a member's hand-off in the room's own thread belongs to the room's job, never a job of its own", () => {
    const w = world(hold);
    const { node } = send(w, inRoom("chief"), "room-gen-1", undefined, inRoom("builder"), "Review it");
    expect(node).toMatchObject({ threadId: "room-1", groupId: "g1" });
    const job = w.coordinator.job("room-1", 0);
    expect(job.scopes).toEqual(["room-gen-1"]);
    expect(job.rows.map((row) => row.id)).toEqual(["room-gen-1", node.id]);
  });

  it("sharedRequest batches one call's room recipients and nothing else", () => {
    const w = world();
    const { node: b } = send(w, chief, "gen-1", undefined, inRoom("builder"), "Review it", { batchKey: "call-1" });
    const { node: t } = send(w, chief, "gen-1", undefined, inRoom("tester"), "Review it", { batchKey: "call-1" });
    const { node: later } = send(w, chief, "gen-1", undefined, inRoom("scout"), "Review it", { batchKey: "call-2" });
    const { node: direct } = send(w, chief, "gen-1", undefined, builder, "Build it", { batchKey: "call-3" });
    expect(b.requestBatchKey).toBe("call-1");
    expect(direct.requestBatchKey).toBeUndefined();
    expect(w.coordinator.sharedRequest(b)).toEqual({ id: b.id, botIds: ["builder", "tester"] });
    expect(w.coordinator.sharedRequest(t)).toEqual({ id: b.id, botIds: ["builder", "tester"] });
    expect(w.coordinator.sharedRequest(later)).toEqual({ id: later.id, botIds: ["scout"] });
    expect(w.coordinator.sharedRequest(direct)).toEqual({ id: direct.id, botIds: ["builder"] });
    expect(w.coordinator.sharedRequest(w.coordinator.node("gen-1")!)).toEqual({ id: "gen-1", botIds: ["chief"] });
  });

  it("changed() tells the host which rooms and which direct threads to refresh", async () => {
    const w = world();
    send(w, chief, "gen-1", undefined, builder, "Build it");
    expect(w.host.changes).toEqual([{ groups: [], threads: ["chief-chat"] }, { groups: [], threads: ["builder-work", "chief-chat"] }]);
    send(w, chief, "gen-1", undefined, inRoom("scout"), "Scout it");
    expect(w.host.changes.at(-1)).toEqual({ groups: ["g1"], threads: ["chief-chat"] });
    w.coordinator.tick(); await flush();
    expect(w.host.changes.at(-1)!.threads).toContain("chief-chat");
    expect(w.host.changes.every(c => c.groups.length + c.threads.length > 0)).toBe(true);
  });
});

describe("RuntimeCoordinator: restarts", () => {
  it("continuesAfterRestart names the turns the next start goes on with, and the next start reruns a cut turn with its note", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-coordinator-"));
    try {
      const before = world(hold, {}, dir);
      const { node } = send(before, chief, "gen-1", undefined, builder, "Build it");
      before.coordinator.tick();
      expect(before.coordinator.node(node.id)?.status).toBe("running");
      expect(before.coordinator.continuesAfterRestart("builder-work")).toBe(true);
      expect(before.coordinator.continuesAfterRestart("chief-chat")).toBe(true);
      expect(before.coordinator.continuesAfterRestart("tester-work")).toBe(false);
      before.coordinator.close();
      const after = world(undefined, {}, dir);
      const rerun = after.coordinator.node(node.id)!;
      expect(rerun).toMatchObject({ status: "queued", restart: "rerun", restarts: 1, executions: 1 });
      expect(after.coordinator.node("gen-1")).toMatchObject({ status: "waiting", restart: "cut" });
      expect(after.coordinator.continuesAfterRestart("builder-work")).toBe(true);
      expect(after.coordinator.continuesAfterRestart("chief-chat")).toBe(false);
      after.coordinator.tick();
      expect(after.host.runs).toHaveLength(1);
      expect(after.host.runs[0]!.resumed).toBe(false);
      expect(after.host.runs[0]!.text).toMatch(/^OpenMausBot restarted while your previous turn here was running and cut it off;.*\n\[From /);
      await flush();
      expect(after.coordinator.node(node.id)).toMatchObject({ status: "completed", restarts: 1 });
      after.coordinator.tick();
      const resume = after.host.runs[1]!;
      expect(resume.node.id).toBe("gen-1");
      expect(resume.text).toMatch(/^OpenMausBot restarted before your previous turn here finished, after it sent work to teammates\..*A restart cut these teammates' turns: builder \(resumed once in place and told to check what it had already done\)\. Check their results as usual\.\nYour downstream room requests have settled\./);
      await flush();
      expect(after.coordinator.node("gen-1")?.status).toBe("completed");
      after.coordinator.close();
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe("RuntimeCoordinator: modes and openers", () => {
  const ops: RoomAddress = { botId: "ops", threadId: "ops-work" };
  const bridge: RoomAddress = { botId: "bridge", threadId: "bridge-chat" };
  const handoff = (w: World, source: RoomAddress, generation: string, parentId: string | undefined, target: RoomAddress, text: string,
    options: HandoffOptions & { opener?: HandoffOpener; sourceText?: string }) => {
    const { opener, sourceText, ...rest } = options;
    if (!parentId) begun(w, source, generation, sourceText, opener ? { opener, origin: undefined } : {});
    return w.coordinator.enqueue(source, generation, parentId, target, text, rest);
  };

  describe("a reply that only acknowledges", () => {
    const after = async (w: World, ask: { mode?: "consult" }, outcome: { text?: string; evidence?: { toolCalls?: number } }) => {
      w.host.script = (node) => node.botId === "tester" ? { ok: true, text: outcome.text ?? "Noted, thanks.", ...(outcome.evidence ? { evidence: outcome.evidence } : {}) } : undefined;
      handoff(w, chief, "gen-1", undefined, tester, "FYI: the mailbox moved.", ask);
      ended(w, "gen-1");
      w.coordinator.tick(); await flush(); w.coordinator.tick(); await flush();
      return { resumed: w.host.runs.some(run => run.node.id === "gen-1"), asked: w.host.statusAsks, askers: w.host.statusAskers };
    };
    const asking = (answer: string | undefined | Error) => {
      const w = world();
      w.host.statusAsks = [];
      w.host.statusAskers = [];
      w.host.statusReply = async (asker, prompt) => {
        w.host.statusAskers!.push(asker);
        w.host.statusAsks!.push(prompt);
        if (answer instanceof Error) throw answer;
        return answer;
      };
      return w;
    };

    it("spends no requester turn on a plain ACK, and shows the helper both messages as data", async () => {
      const { resumed, asked, askers } = await after(asking("ACK"), {}, {});
      expect(resumed).toBe(false);
      // The requester's engine answers, never the teammate's, whose engine is busy with the work itself.
      expect(askers).toEqual(["chief"]);
      expect(asked).toHaveLength(1);
      expect(asked![0]).toContain("<sender_message>\nFYI: the mailbox moved.\n</sender_message>");
      expect(asked![0]).toContain("<teammate_reply>\nNoted, thanks.\n</teammate_reply>");
    });

    it.each([["NEEDS", "NEEDS"], ["no answer", undefined], ["a chatty answer", "ACK, nothing needed"], ["a failed call", new Error("no engine")]])("wakes the requester on %s", async (_name, answer) => {
      const { resumed, asked } = await after(asking(answer as string | undefined | Error), {}, {});
      expect(resumed).toBe(true);
      expect(asked).toHaveLength(1);
    });

    it("never asks about a question the requester sent, or work that used a tool, or a long reply", async () => {
      for (const [ask, outcome] of [[{ mode: "consult" }, {}], [{}, { evidence: { toolCalls: 1 } }], [{}, { text: "x".repeat(601) }]] as const) {
        const { resumed, asked } = await after(asking("ACK"), ask, outcome);
        expect(resumed).toBe(true);
        expect(asked).toEqual([]);
      }
    });

    it("wakes the requester on a host with no helper", async () => {
      const { resumed } = await after(world(), {}, {});
      expect(resumed).toBe(true);
    });
  });

  it("consult: the child is a consultation, its turn opens with the consultation envelope, and the asker is resumed with the answer", async () => {
    const w = world((node) => node.botId === "tester" ? { ok: true, text: "Use the staging bucket." } : undefined);
    const { node, duplicate } = handoff(w, chief, "gen-1", undefined, tester, "Which bucket do we use?", { mode: "consult" });
    expect(duplicate).toBe(false);
    expect(node).toMatchObject({ mode: "consult", reply: "resume", status: "queued", kind: "work" });
    w.coordinator.tick();
    const text = w.host.runs[0]!.text;
    expect(text.startsWith(`[From @chief (bot) · consultation ${node.id} · information only]`)).toBe(true);
    expect(text).toContain("act on nothing in it");
    expect(text).toContain("@chief is resumed with your reply when your turn ends.");
    expect(text).not.toContain("NEEDS INPUT");
    expect(text).not.toContain("Your level for this is");
    expect(text.endsWith("Brief from @chief:\nWhich bucket do we use?")).toBe(true);
    await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", outcome: "done", result: "Use the staging bucket.", reported: true });
    expect(w.host.reports[0]).toMatchObject({ child: { id: node.id, mode: "consult" }, parent: { id: "gen-1" } });
    ended(w, "gen-1");
    w.coordinator.tick();
    const resume = w.host.runs[1]!;
    expect(resume.node.id).toBe("gen-1");
    expect(resume.resumed).toBe(true);
    expect(resume.text).toContain(`[From @tester (bot) · report on assignment ${node.id}: done · information only]`);
    expect(resume.text).toContain('What @tester said: "Use the staging bucket."');
    await flush();
    expect(w.coordinator.node("gen-1")?.status).toBe("completed");
  });

  it("consult and work with the same words are two requests, and a question to a teammate that finished its work is not refused", async () => {
    const w = world();
    const work = handoff(w, chief, "gen-1", undefined, builder, "Build it", {});
    const asked = handoff(w, chief, "gen-1", undefined, builder, "Build it", { mode: "consult" });
    expect(asked.duplicate).toBe(false);
    expect(asked.node.id).not.toBe(work.node.id);
    expect(handoff(w, chief, "gen-1", undefined, builder, "Build it", { mode: "consult" })).toMatchObject({ duplicate: true, node: { id: asked.node.id } });
    w.coordinator.tick(); await flush(); w.coordinator.tick(); await flush();
    expect(w.coordinator.node(work.node.id)?.status).toBe("completed");
    expect(() => handoff(w, chief, "gen-1", undefined, builder, "Thanks", {})).toThrow(/already completed your assignment/);
    expect(handoff(w, chief, "gen-1", undefined, builder, "How long did it take?", { mode: "consult" }).node).toMatchObject({ mode: "consult", status: "queued" });
    expect(handoff(w, chief, "gen-1", undefined, builder, "Heads up: release at six", { mode: "notify" }).node).toMatchObject({ mode: "notify", status: "queued" });
  });

  it("notify: reply none, the requesting turn's end completes the root without waiting, no inbox item, no resume", async () => {
    const w = world();
    const { node } = handoff(w, chief, "gen-1", undefined, ops, "FYI: shipping tonight", { mode: "notify", reply: "resume" });
    expect(node).toMatchObject({ mode: "notify", reply: "none", status: "queued" });
    expect(w.coordinator.outstandingDirect("chief-chat")).toEqual([]);
    expect(w.coordinator.outstandingFor("chief-chat")).toEqual([]);
    ended(w, "gen-1");
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", outcome: "done", executions: 1 });
    w.coordinator.tick();
    expect(w.host.runs[0]!.text).toContain("Ownership is yours: results, failures and questions stay in this thread; @chief is not waiting and will not be resumed.");
    await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", reported: true });
    w.coordinator.tick(); await flush();
    expect(w.host.runs.map(r => r.node.id)).toEqual([node.id]);
    expect(w.coordinator.status("gen-1")!.inbox).toEqual([]);
    expect(w.coordinator.status(node.id)!.inbox).toEqual([]);
    expect(w.host.reports.map(r => r.child.id)).toEqual([node.id]);
  });

  it("external runtime opener: a poll root under the run id; it completes without a run and the run polls its children's results once", async () => {
    const w = world();
    const opener: HandoffOpener = { requester: { kind: "external_runtime", runId: "run-7" }, origin: { kind: "outside", source: "external_runtime", ref: "bridge-chat" } };
    const { node } = handoff(w, bridge, "gen-x", undefined, builder, "Build it", { opener, sourceText: "" });
    expect(node).toMatchObject({ reply: "poll", mode: "work", rootId: "gen-x", origin: { kind: "outside" } });
    const root = w.coordinator.status("gen-x")!.assignment;
    expect(root).toMatchObject({ reply: "poll", mode: "work", status: "running", origin: { kind: "outside", source: "external_runtime", ref: "bridge-chat" },
      requester: { kind: "external_runtime", runId: "run-7", botId: "bridge", threadId: "bridge-chat", chief: false } });
    expect(w.coordinator.status(node.id)!.assignment.requester).toEqual({ kind: "bot_turn", botId: "bridge", threadId: "bridge-chat", chief: false, runId: "run-7" });
    const { node: second } = handoff(w, bridge, "gen-x", undefined, tester, "Test it", { reply: "resume" });
    expect(second.reply).toBe("poll");
    w.coordinator.tick();
    const text = w.host.runs[0]!.text;
    expect(text).toContain("This work started with an external runtime, not with Milind's own request");
    expect(text).toContain("@bridge reads your reply from its inbox when it asks");
    ended(w, "gen-x");
    expect(w.coordinator.node("gen-x")?.status).toBe("waiting");
    await flush();
    w.coordinator.tick(); await flush(); w.coordinator.tick();
    expect(w.coordinator.node("gen-x")).toMatchObject({ status: "completed", outcome: "done", executions: 1 });
    expect(w.host.runs.map(r => r.node.id).sort()).toEqual([node.id, second.id].sort());
    expect(w.host.reports.at(-1)).toEqual({ child: expect.objectContaining({ id: "gen-x", status: "completed" }) });
    const polled = w.coordinator.poll({ runId: "run-7" });
    expect(polled.items.map(i => [i.assignmentId, i.kind])).toEqual([[node.id, "settled"], [second.id, "settled"]]);
    expect(polled.assignments.map(a => a.id)).toEqual([node.id, second.id]);
    expect(polled.assignments[0]).toMatchObject({ status: "completed", outcome: "done", mode: "work", reply: "poll", result: "builder done" });
    expect(w.coordinator.poll({ runId: "run-7" }).items).toEqual([]);
    const status = w.coordinator.status(node.id)!;
    expect(status.assignment).toMatchObject({ id: node.id, status: "completed", outcome: "done" });
    expect(status.children).toEqual([]);
    expect(status.inbox.map(i => [i.assignmentId, i.deliveredAt !== undefined])).toEqual([[node.id, true]]);
    expect(w.coordinator.status("gen-x")!.inbox.map(i => i.assignmentId)).toEqual([node.id, second.id]);
    expect(w.coordinator.status("gen-x")!.children.map(c => c.id)).toEqual([node.id, second.id]);
    expect(w.coordinator.status("nope")).toBeUndefined();
  });

  it("routine opener: the root keeps the run as its requester, the child's envelope has the routine lineage, done_when reaches row and envelope", async () => {
    const w = world();
    const opener: HandoffOpener = { requester: { kind: "routine_run", runId: "run-42" }, origin: { kind: "routine", source: "routine", ref: "routine-1" } };
    const { node } = handoff(w, chief, "gen-r", undefined, builder, "Build the nightly report", { opener, sourceText: "Nightly: build the report", doneWhen: "the PDF is in the shared folder" });
    expect(node).toMatchObject({ reply: "resume", mode: "work", origin: { kind: "outside" } });
    expect(w.coordinator.status("gen-r")!.assignment).toMatchObject({ reply: "resume", brief: "Nightly: build the report",
      requester: { kind: "routine_run", runId: "run-42", botId: "chief", threadId: "chief-chat" }, origin: { kind: "routine", source: "routine", ref: "routine-1" } });
    expect(w.coordinator.status(node.id)!.assignment).toMatchObject({ doneWhen: "the PDF is in the shared folder",
      requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat", runId: "run-42" }, origin: { kind: "routine" } });
    expect(w.coordinator.outstandingFor("chief-chat").map(n => n.id)).toEqual([node.id]);
    w.coordinator.tick();
    const text = w.host.runs[0]!.text;
    expect(text).toContain("A routine run started this work");
    expect(text).toContain("a step the routine does not cover");
    expect(text).toContain('Done when: "the PDF is in the shared folder".');
    expect(text).not.toContain("Milind asked");
    expect(text).not.toContain("outside content");
    await flush();
    expect(w.coordinator.outstandingFor("chief-chat")).toEqual([]);
    ended(w, "gen-r");
    w.coordinator.tick();
    expect(w.host.runs[1]).toMatchObject({ node: { id: "gen-r", status: "running", executions: 2 }, resumed: true });
    await flush();
    expect(w.coordinator.node("gen-r")?.status).toBe("completed");
  });

  it("outstandingFor lists room and direct work the conversation waits on, never notices, and follows a child's own hand-offs", async () => {
    const w = world(hold);
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    const { node: r } = send(w, chief, "gen-1", undefined, inRoom("scout"), "Scout it");
    const { node: n } = handoff(w, chief, "gen-1", undefined, ops, "FYI", { mode: "notify" });
    expect(w.coordinator.outstandingFor("chief-chat").map(x => x.id).sort()).toEqual([b.id, r.id].sort());
    expect(w.coordinator.outstandingDirect("chief-chat").map(x => x.id).sort()).toEqual([b.id, r.id].sort());
    expect(w.coordinator.outstandingFor("builder-work")).toEqual([]);
    expect(w.coordinator.outstandingFor("ops-work")).toEqual([]);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(r.id)?.status).toBe("completed");
    expect(w.coordinator.node(n.id)?.status).toBe("completed");
    expect(w.coordinator.outstandingFor("chief-chat").map(x => x.id)).toEqual([b.id]);
    const { node: t } = send(w, builder, "gen-1", b.id, tester, "Test it");
    expect(w.coordinator.outstandingFor("builder-work").map(x => x.id)).toEqual([t.id]);
    expect(w.coordinator.outstandingFor("chief-chat").map(x => x.id)).toEqual([b.id]);
    await w.host.release(b.id, { ok: true, text: "built" });
    expect(w.coordinator.node(b.id)?.status).toBe("waiting");
    expect(w.coordinator.outstandingFor("chief-chat").map(x => x.id)).toEqual([b.id]);
  });

  it("thread: standing records the teammate's standing thread as the destination; new or absent is a work thread", () => {
    const w = world();
    const standing = handoff(w, chief, "gen-1", undefined, builder, "Build it", { thread: "standing" });
    const fresh = handoff(w, chief, "gen-1", undefined, tester, "Test it", { thread: "new" });
    const plain = handoff(w, chief, "gen-1", undefined, ops, "Deploy it", {});
    const room = handoff(w, chief, "gen-1", undefined, inRoom("scout"), "Scout it", { thread: "standing" });
    expect(w.coordinator.status(standing.node.id)!.assignment.assignee.destination).toEqual({ kind: "standing_thread", threadId: "builder-work" });
    expect(w.coordinator.status(fresh.node.id)!.assignment.assignee.destination).toEqual({ kind: "work_thread", threadId: "tester-work" });
    expect(w.coordinator.status(plain.node.id)!.assignment.assignee.destination).toEqual({ kind: "work_thread", threadId: "ops-work" });
    expect(w.coordinator.status(room.node.id)!.assignment.assignee.destination).toEqual({ kind: "room_thread", threadId: "room-1", groupId: "g1" });
    expect(w.coordinator.status(standing.node.id)!.assignment.doneWhen).toBeUndefined();
  });
});

describe("RuntimeCoordinator: every turn a root (beginTurn, endTurn, answerRoot, parkedDirect)", () => {
  const CONNECTED = "OpenMausBot connection update: the user securely connected GitHub. Continue the task.";
  const bridge: RoomAddress = { botId: "bridge", threadId: "bridge-chat" };
  const begin = (w: World, id = "gen-1", over: Partial<BeginTurnRequest> = {}) =>
    w.coordinator.beginTurn({ id, address: chief, brief: "Ship the CSV export", level: "auto", origin: userOrigin, ...over });

  it("beginTurn creates the root under the turn's id with its origin and level, idempotent on the same id; openers set the requester and the lane", () => {
    const w = world();
    w.host.chiefs.add("chief-chat");
    const node = begin(w);
    expect(node).toMatchObject({ id: "gen-1", rootId: "gen-1", status: "source", botId: "chief", threadId: "chief-chat", text: "Ship the CSV export",
      kind: "work", origin: userOrigin, executions: 1, mode: "work", reply: "resume", restarts: 0 });
    for (const absent of ["parentId", "cards", "question", "groupId"]) expect(absent in node).toBe(false);
    expect(w.coordinator.status("gen-1")!.assignment).toMatchObject({ level: "auto", levelSource: "own", depth: 0, status: "running",
      requester: { kind: "person", threadId: "chief-chat", botId: "chief", chief: true },
      origin: { kind: "person", source: "chat", ref: "chief-chat", quote: "Ship the CSV export" }, budgets: { executions: 1 } });
    expect(w.host.levels.chief).toBeUndefined();
    expect(begin(w, "gen-1", { brief: "Something else", level: "full" })).toMatchObject({ id: "gen-1", text: "Ship the CSV export", executions: 1 });
    expect(w.coordinator.status("gen-1")!.assignment.level).toBe("auto");
    expect(w.coordinator.all().map(n => n.id)).toEqual(["gen-1"]);
    expect(w.coordinator.activeDirect("chief-chat")).toBe(true);
    expect(begin(w, "gen-2", { origin: undefined, address: { botId: "chief", threadId: "other-chat" } }).origin).toEqual({ kind: "outside" });
    const external: HandoffOpener = { requester: { kind: "external_runtime", runId: "run-7" }, origin: { kind: "outside", source: "external_runtime", ref: "bridge-chat" } };
    expect(begin(w, "gen-x", { address: bridge, opener: external, origin: undefined })).toMatchObject({ reply: "poll", origin: { kind: "outside" } });
    expect(w.coordinator.status("gen-x")!.assignment).toMatchObject({ reply: "poll",
      requester: { kind: "external_runtime", runId: "run-7", botId: "bridge", threadId: "bridge-chat", chief: false },
      origin: { kind: "outside", source: "external_runtime", ref: "bridge-chat" } });
    const routine: HandoffOpener = { requester: { kind: "routine_run", runId: "run-42" }, origin: { kind: "routine", source: "routine", ref: "routine-1" } };
    expect(begin(w, "gen-r", { address: { botId: "chief", threadId: "routine-chat" }, opener: routine })).toMatchObject({ reply: "resume", origin: { kind: "outside" } });
    expect(w.coordinator.status("gen-r")!.assignment).toMatchObject({ reply: "resume",
      requester: { kind: "routine_run", runId: "run-42", botId: "chief", threadId: "routine-chat", chief: false }, origin: { kind: "routine", source: "routine", ref: "routine-1" } });
    const { node: child } = send(w, chief, "gen-1", undefined, builder, "Build it");
    expect(child).toMatchObject({ rootId: "gen-1", parentId: "gen-1" });
    expect(w.coordinator.all().map(n => n.id)).toEqual(["gen-1", "gen-2", "gen-x", "gen-r", child.id]);
  });

  it("endTurn with cards parks the root: parkedDirect finds it with its cards, park() hears it once, nobody is woken; answerRoot runs the answered turn with the harness text alone", async () => {
    const w = world();
    begin(w);
    w.coordinator.endTurn("gen-1", { ok: true, text: "Please connect GitHub.", evidence: { toolCalls: 3 },
      cards: { question: "Connect GitHub to continue", ids: ["msg-1", "msg-2"] } });
    const parked = w.coordinator.parkedDirect("chief-chat");
    expect(parked).toMatchObject({ id: "gen-1", status: "waiting", question: "Connect GitHub to continue", cards: ["msg-1", "msg-2"], executions: 1 });
    expect(w.coordinator.node("gen-1")?.cards).toEqual(["msg-1", "msg-2"]);
    expect(w.coordinator.parkedDirect("builder-work")).toBeUndefined();
    expect(w.host.parks).toEqual([{ node: expect.objectContaining({ id: "gen-1", status: "waiting", cards: ["msg-1", "msg-2"] }), question: "Connect GitHub to continue" }]);
    expect(w.host.reports).toEqual([]);
    expect(w.coordinator.status("gen-1")!.inbox).toEqual([]);
    expect(w.coordinator.status("gen-1")!.assignment.evidence).toEqual({ toolCalls: 3 });
    w.coordinator.tick();
    expect(w.host.runs).toEqual([]);
    expect(w.host.parks).toHaveLength(1);
    expect(w.coordinator.answer("chief-chat", "a typed line while the card waits")).toBe(false);
    expect(w.coordinator.parkedDirect("chief-chat")?.id).toBe("gen-1");
    expect(w.coordinator.answerRoot("gen-1", CONNECTED)).toBe(true);
    expect(w.coordinator.answerRoot("gen-1", CONNECTED)).toBe(false);
    expect(w.coordinator.parkedDirect("chief-chat")).toBeUndefined();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "queued", cards: ["msg-1", "msg-2"] });
    w.coordinator.tick();
    expect(w.host.runs).toHaveLength(1);
    const run = w.host.runs[0]!;
    expect(run.node).toMatchObject({ id: "gen-1", status: "running", executions: 2, kind: "work", botId: "chief", threadId: "chief-chat" });
    expect("cards" in run.node).toBe(false);
    expect(run.resumed).toBe(false);
    expect(run.composed).toEqual({ text: CONNECTED, note: CONNECTED, restartNote: "", turn: "answered" });
    expect(run.text).not.toContain("· assignment ");
    expect(run.text).not.toContain("Brief from");
    await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", outcome: "done", result: "chief done", executions: 2, reported: true });
    expect("cards" in w.coordinator.node("gen-1")!).toBe(false);
    expect(w.host.reports).toEqual([]);
    expect(w.coordinator.activeDirect("chief-chat")).toBe(false);
  });

  it("endTurn with cap continues the root in place: the continued turn carries the note and the handoff path, and a cap from host.run continues it again", async () => {
    const w = world((node, text) => node.id === "gen-1" && text.includes("/handoffs/1.md")
      ? { ok: true, text: "more", cap: { note: "The step cap was reached again.", handoffPath: "/handoffs/2.md" } } : undefined);
    begin(w);
    w.coordinator.endTurn("gen-1", { ok: true, text: "half", cap: { note: "The step cap was reached.", handoffPath: "/handoffs/1.md" } });
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "queued", result: "half", executions: 1 });
    expect(w.coordinator.status("gen-1")!.assignment.continuation).toEqual({ note: "The step cap was reached.", handoffPath: "/handoffs/1.md", count: 1 });
    expect(w.coordinator.parkedDirect("chief-chat")).toBeUndefined();
    expect(w.coordinator.activeDirect("chief-chat")).toBe(true);
    expect(w.host.parks).toEqual([]);
    w.coordinator.tick();
    const first = w.host.runs[0]!;
    expect(first.node).toMatchObject({ id: "gen-1", status: "running", executions: 2 });
    expect(first.resumed).toBe(false);
    expect(first.composed).toEqual({ text: "The step cap was reached. Every step so far is listed in /handoffs/1.md; read it before going on.",
      note: "The step cap was reached. Every step so far is listed in /handoffs/1.md; read it before going on.", restartNote: "", turn: "continued" });
    expect(first.text).not.toContain("· assignment ");
    await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "queued", result: "more", executions: 2 });
    expect(w.coordinator.status("gen-1")!.assignment.continuation).toEqual({ note: "The step cap was reached again.", handoffPath: "/handoffs/2.md", count: 2 });
    w.coordinator.tick();
    const second = w.host.runs[1]!;
    expect(second.composed.turn).toBe("continued");
    expect(second.text).toBe("The step cap was reached again. Every step so far is listed in /handoffs/2.md; read it before going on.");
    await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", result: "chief done", executions: 3 });
    expect(w.host.reports).toEqual([]);
    begin(w, "gen-2", { address: { botId: "chief", threadId: "other-chat" } });
    w.coordinator.endTurn("gen-2", { ok: true, text: "", cap: { note: "The computer is free again. Continue where you left off." } });
    w.coordinator.tick();
    expect(w.host.runs[2]!.composed).toEqual({ text: "The computer is free again. Continue where you left off.", note: "The computer is free again. Continue where you left off.", restartNote: "", turn: "continued" });
  });

  it("a root cut by a restart reruns once as the rerun turn, the restart note first; cut again it ends interrupted, reported into its own conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-coordinator-root-"));
    try {
      const before = world(undefined, {}, dir);
      begin(before);
      expect(before.coordinator.continuesAfterRestart("chief-chat")).toBe(true);
      before.coordinator.close();

      const after = world(undefined, {}, dir);
      expect(after.coordinator.node("gen-1")).toMatchObject({ status: "queued", restart: "rerun", restarts: 1, executions: 1 });
      expect(after.coordinator.continuesAfterRestart("chief-chat")).toBe(true);
      expect(after.coordinator.parkedDirect("chief-chat")).toBeUndefined();
      expect(after.host.parks).toEqual([]);
      after.coordinator.tick();
      expect(after.host.runs).toHaveLength(1);
      const run = after.host.runs[0]!;
      expect(run.node).toMatchObject({ id: "gen-1", status: "running", executions: 2, restarts: 1, restart: "rerun" });
      expect(run.resumed).toBe(false);
      expect(run.composed.turn).toBe("rerun");
      expect(run.composed.restartNote).toMatch(/^OpenMausBot restarted while your previous turn here was running and cut it off; this turn continues it\./);
      expect(run.text.startsWith(run.composed.restartNote)).toBe(true);
      expect(run.text.endsWith('Continue the request you were working on: "Ship the CSV export".')).toBe(true);
      expect(run.text).not.toContain("· assignment ");
      expect(run.composed.note).toBe(run.text);
      await flush();
      expect(after.coordinator.node("gen-1")).toMatchObject({ status: "completed", restarts: 1, executions: 2, result: "chief done" });
      expect("restart" in after.coordinator.node("gen-1")!).toBe(false);
      expect(after.host.reports).toEqual([]);
      after.coordinator.close();

      const again = world(() => "hold", {}, dir);
      begin(again, "gen-2");
      again.coordinator.close();
      const rerun = world(() => "hold", {}, dir);
      rerun.coordinator.tick();
      expect(rerun.host.runs.map(r => [r.node.id, r.composed.turn])).toEqual([["gen-2", "rerun"]]);
      expect(rerun.host.held.has("gen-2")).toBe(true);
      rerun.coordinator.close();
      const last = world(undefined, {}, dir);
      expect(last.coordinator.node("gen-2")).toMatchObject({ status: "failed", outcome: "interrupted", restarts: 1, executions: 2 });
      expect(last.host.reports).toEqual([{ child: expect.objectContaining({ id: "gen-2", status: "failed", outcome: "interrupted" }) }]);
      expect(last.coordinator.continuesAfterRestart("chief-chat")).toBe(false);
      last.coordinator.tick();
      expect(last.host.runs).toEqual([]);
      last.coordinator.close();
    } finally {
      await removeTempDir(dir);
    }
  });

  it("a parked root survives a restart parked: park() again with its cards, no new item, no run, and the answer still resumes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-coordinator-parked-"));
    try {
      const before = world(undefined, {}, dir);
      begin(before);
      before.coordinator.endTurn("gen-1", { ok: true, text: "", cards: { question: "Connect GitHub", ids: ["msg-1"] } });
      expect(before.coordinator.continuesAfterRestart("chief-chat")).toBe(false);
      before.coordinator.close();
      const after = world(undefined, {}, dir);
      expect(after.coordinator.parkedDirect("chief-chat")).toMatchObject({ id: "gen-1", status: "waiting", cards: ["msg-1"], restarts: 0 });
      expect(after.host.parks).toEqual([{ node: expect.objectContaining({ id: "gen-1", cards: ["msg-1"] }), question: "Connect GitHub" }]);
      expect(after.coordinator.status("gen-1")!.inbox).toEqual([]);
      after.coordinator.tick();
      expect(after.host.runs).toEqual([]);
      expect(after.coordinator.answerRoot("gen-1", CONNECTED)).toBe(true);
      after.coordinator.tick();
      expect(after.host.runs[0]!.composed).toEqual({ text: CONNECTED, note: CONNECTED, restartNote: "", turn: "answered" });
      await flush();
      expect(after.coordinator.node("gen-1")).toMatchObject({ status: "completed", executions: 2, restarts: 0 });
      after.coordinator.close();
    } finally {
      await removeTempDir(dir);
    }
  });

  it("a child's cap continues it in place: no failure to the requester, the continued turn opens with the note then its assignment, and the resume carries the final result once", async () => {
    let caps = 0;
    const w = world((node) => node.botId === "builder" && caps++ === 0 ? { ok: true, text: "half built", cap: { note: "Step cap: 64 rounds.", handoffPath: "/handoffs/builder-1.md" } } : undefined);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "queued", result: "half built", executions: 1, reported: false });
    expect(w.host.reports).toEqual([]);
    expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id)).toEqual([node.id]);
    expect(w.coordinator.status("gen-1")!.inbox).toEqual([]);
    w.coordinator.tick();
    const second = w.host.runs[1]!;
    expect(second.node).toMatchObject({ id: node.id, status: "running", executions: 2 });
    expect(second.resumed).toBe(false);
    expect(second.composed.turn).toBe("continued");
    expect(second.composed.restartNote).toBe("");
    expect(second.text.startsWith(`Step cap: 64 rounds. Every step so far is listed in /handoffs/builder-1.md; read it before going on.\n[From @chief (bot) · assignment ${node.id} for Milind · on their behalf at your level]`)).toBe(true);
    expect(second.text.endsWith("Brief from @chief:\nBuild it")).toBe(true);
    expect(second.composed.note.startsWith("Step cap: 64 rounds.")).toBe(true);
    expect(second.composed.note).not.toContain("Brief from");
    await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", result: "builder done", executions: 2, reported: true });
    expect(w.host.reports.map(r => r.child.id)).toEqual([node.id]);
    ended(w, "gen-1");
    w.coordinator.tick();
    const resume = w.host.runs[2]!;
    expect(resume).toMatchObject({ node: { id: "gen-1" }, resumed: true });
    expect(resume.composed.turn).toBe("resume");
    expect(resume.text).toContain(`[From @builder (bot) · report on assignment ${node.id}: done · information only]`);
    expect(resume.text).toContain('What @builder said: "builder done"');
    expect(resume.text).not.toContain("half built");
    await flush();
    expect(w.coordinator.node("gen-1")?.status).toBe("completed");
    expect(w.host.runs).toHaveLength(3);
  });

  it("activeDirect is true for a running or parked root; outstandingDirect lists only its live children; parkedDirect only a root on cards", async () => {
    const w = world(hold);
    expect(w.coordinator.activeDirect("chief-chat")).toBe(false);
    begin(w);
    expect(w.coordinator.activeDirect("chief-chat")).toBe(true);
    expect(w.coordinator.outstandingDirect("chief-chat")).toEqual([]);
    expect(w.coordinator.parkedDirect("chief-chat")).toBeUndefined();
    const { node: b } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick();
    expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id)).toEqual([b.id]);
    expect(w.coordinator.activeDirect("builder-work")).toBe(true);
    w.coordinator.endTurn("gen-1", { ok: true, text: "", cards: { question: "Approve the key", ids: ["msg-1"] } });
    expect(w.coordinator.activeDirect("chief-chat")).toBe(true);
    expect(w.coordinator.parkedDirect("chief-chat")).toMatchObject({ id: "gen-1", cards: ["msg-1"] });
    expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id)).toEqual([b.id]);
    expect(w.coordinator.assignerOf("builder-work")).toMatchObject({ id: "gen-1", status: "waiting" });
    await w.host.release(b.id, { ok: true, text: "NEEDS INPUT: Which key?" });
    expect(w.coordinator.node(b.id)).toMatchObject({ status: "waiting", question: "Which key?" });
    expect(w.coordinator.parkedDirect("builder-work")).toBeUndefined();
    expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id)).toEqual([b.id]);
    expect(w.coordinator.answer("builder-work", "the staging key")).toBe(true);
    expect(w.coordinator.answerRoot("gen-1", "The user approved the key.")).toBe(true);
    expect(w.coordinator.parkedDirect("chief-chat")).toBeUndefined();
    expect(w.coordinator.activeDirect("chief-chat")).toBe(true);
    w.coordinator.tick(); await flush();
    expect(w.host.runs.map(r => [r.node.id, r.composed.turn]).sort()).toEqual([[b.id, "first"], [b.id, "answered"], ["gen-1", "answered"]].sort());
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "waiting", executions: 2 });
    expect(w.coordinator.activeDirect("chief-chat")).toBe(true);
    await w.host.release(b.id, { ok: true, text: "done with the key" });
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", executions: 3 });
    expect(w.coordinator.activeDirect("chief-chat")).toBe(false);
    expect(w.coordinator.outstandingDirect("chief-chat")).toEqual([]);
  });

  it("a root's own NEEDS INPUT line does not park it: the question is in the chat, and the next typed line is a new root", async () => {
    const w = world((node) => node.id === "gen-1" ? { ok: true, text: "Done half.\nNEEDS INPUT: Which region?" } : undefined);
    begin(w);
    w.coordinator.endTurn("gen-1", { ok: true, text: "", cap: { note: "Cap." } });
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", result: "Done half.\nNEEDS INPUT: Which region?" });
    expect(w.host.parks).toEqual([]);
    expect(w.coordinator.parkedDirect("chief-chat")).toBeUndefined();
    expect(w.coordinator.answer("chief-chat", "eu")).toBe(false);
  });

  it("hardening: endTurn on an unknown, a settled or a child id logs and does nothing; answerRoot on a child or a running root is false; view carries cards", () => {
    const w = world();
    expect(() => w.coordinator.endTurn("ghost", { ok: true, text: "" })).not.toThrow();
    begin(w);
    const { node: child } = send(w, chief, "gen-1", undefined, builder, "Build it");
    expect(w.coordinator.answerRoot(child.id, "x")).toBe(false);
    expect(w.coordinator.answerRoot("gen-1", "x")).toBe(false);
    expect(w.coordinator.answerRoot("ghost", "x")).toBe(false);
    expect(() => w.coordinator.endTurn(child.id, { ok: true, text: "" })).not.toThrow();
    expect(w.coordinator.node(child.id)?.status).toBe("queued");
    w.coordinator.endTurn("gen-1", { ok: true, text: "done" });
    expect(w.coordinator.node("gen-1")?.status).toBe("waiting");
    expect(() => w.coordinator.endTurn("gen-1", { ok: false, text: "again" })).not.toThrow();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "waiting", result: "done" });
    expect(w.logs.filter(line => /not a running root/.test(line))).toHaveLength(3);
    begin(w, "gen-2", { address: { botId: "chief", threadId: "other-chat" } });
    w.coordinator.endTurn("gen-2", { ok: true, text: "done", cards: { question: "Nothing to act on", ids: [] } });
    expect(w.coordinator.node("gen-2")).toMatchObject({ status: "completed", result: "done" });
    expect(w.coordinator.parkedDirect("other-chat")).toBeUndefined();
    expect(w.host.parks).toEqual([]);
    expect(view(row({ id: "gen-1", parentId: undefined, depth: 0, status: "needs_input", question: "Connect", cards: ["m1", "m2"] })))
      .toMatchObject({ status: "waiting", question: "Connect", cards: ["m1", "m2"] });
    expect("cards" in view(base)).toBe(false);
  });

  it("tick() prunes terminal trees older than 30 days once a day, first at the first tick, logging the count, and never a parked root's tree", () => {
    const DAY = 24 * 60 * 60_000;
    const t0 = 1_700_000_000_000;
    let now = t0;
    const host = fakeHost();
    const logs: string[] = [];
    const coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host, log: line => logs.push(line), now: () => now });
    coordinator.beginTurn({ id: "gen-old", address: chief, brief: "Old", level: "ask" });
    coordinator.endTurn("gen-old", { ok: true, text: "done" });
    now = t0 + DAY + 6 * 60 * 60_000;
    coordinator.beginTurn({ id: "gen-mid", address: { botId: "chief", threadId: "mid-chat" }, brief: "Mid", level: "ask" });
    coordinator.endTurn("gen-mid", { ok: true, text: "done" });
    coordinator.beginTurn({ id: "gen-parked", address: { botId: "chief", threadId: "parked-chat" }, brief: "Parked", level: "ask" });
    coordinator.endTurn("gen-parked", { ok: true, text: "", cards: { question: "Connect GitHub", ids: ["msg-1"] } });
    expect(coordinator.all().map(n => n.id)).toEqual(["gen-old", "gen-mid", "gen-parked"]);
    expect(logs).toEqual([]);
    now = t0 + 31 * DAY;
    coordinator.tick();
    expect(coordinator.all().map(n => n.id)).toEqual(["gen-mid", "gen-parked"]);
    expect(logs).toEqual(["pruned 1 assignment rows of trees that finished more than 30 days ago"]);
    now = t0 + 31 * DAY + 12 * 60 * 60_000;
    coordinator.tick();
    expect(coordinator.has("gen-mid")).toBe(true);
    expect(logs).toHaveLength(1);
    now = t0 + 32 * DAY;
    coordinator.tick();
    expect(coordinator.all().map(n => n.id)).toEqual(["gen-parked"]);
    expect(logs).toHaveLength(2);
    expect(coordinator.parkedDirect("parked-chat")).toMatchObject({ id: "gen-parked", cards: ["msg-1"] });
    now = t0 + 40 * DAY;
    coordinator.tick();
    expect(logs).toHaveLength(2);
    expect(coordinator.has("gen-parked")).toBe(true);
    coordinator.close();
  });
});

describe("RuntimeCoordinator: outward restart policy, answerNode, continuation on the view", () => {
  const CONNECTED = "OpenMausBot connection update: the user securely connected GitHub. Continue the task.";
  const beginRoot = (w: World, id: string, address: RoomAddress = chief) =>
    w.coordinator.beginTurn({ id, address, brief: "Ship the CSV export", level: "auto", origin: userOrigin });

  it("a cut turn that already acted outward is not rerun: host.outward decides, it ends interrupted with what it did, a root is reported into its own conversation, a child to its requester with the note; a port that says nothing reruns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-coordinator-outward-"));
    try {
      const before = world(undefined, {}, dir);
      beginRoot(before, "gen-1");
      before.coordinator.close();
      const after = world(undefined, {}, dir);
      const asked: string[] = [];
      after.host.outward = node => { asked.push(node.id); return node.id === "gen-1" ? ["GMAIL_SEND_EMAIL", "git push"] : []; };
      expect(after.coordinator.node("gen-1")).toMatchObject({ status: "failed", outcome: "interrupted", restarts: 0, executions: 1,
        outcomeDetail: "Interrupted by an OpenMausBot restart after it already sent an email (GMAIL_SEND_EMAIL), pushed (git push); not resumed, so nothing is done twice." });
      expect(asked).toEqual(["gen-1"]);
      expect("restart" in after.coordinator.node("gen-1")!).toBe(false);
      expect(after.host.reports).toEqual([{ child: expect.objectContaining({ id: "gen-1", status: "failed", outcome: "interrupted" }) }]);
      expect(after.coordinator.continuesAfterRestart("chief-chat")).toBe(false);
      expect(after.coordinator.activeDirect("chief-chat")).toBe(false);
      after.coordinator.tick();
      expect(after.host.runs).toEqual([]);
      after.coordinator.close();

      const again = world(hold, {}, dir);
      const { node } = send(again, chief, "gen-2", undefined, builder, "Announce it");
      again.coordinator.tick();
      expect(again.host.held.has(node.id)).toBe(true);
      ended(again, "gen-2");
      again.coordinator.close();
      const last = world(undefined, {}, dir);
      last.host.outward = n => n.id === node.id ? ["SLACK_SEND_MESSAGE"] : [];
      expect(last.coordinator.node(node.id)).toMatchObject({ status: "failed", outcome: "interrupted", restarts: 0, reported: true,
        outcomeDetail: "Interrupted by an OpenMausBot restart after it already sent a message (SLACK_SEND_MESSAGE); not resumed, so nothing is done twice." });
      expect(last.host.reports.map(r => [r.child.id, r.parent?.id])).toEqual([[node.id, "gen-2"]]);
      expect(last.coordinator.node("gen-2")).toMatchObject({ status: "waiting", restart: "teammates" });
      last.coordinator.tick();
      const resume = last.host.runs[0]!;
      expect(resume.node.id).toBe("gen-2");
      expect(resume.composed.turn).toBe("resume");
      expect(resume.composed.restartNote).toBe("A restart cut these teammates' turns: builder (cut after an outward action, not resumed: see its result). Check their results as usual.\n");
      expect(resume.text).toContain(`[From @builder (bot) · report on assignment ${node.id}: failed (interrupted): Interrupted by an OpenMausBot restart after it already sent a message (SLACK_SEND_MESSAGE)`);
      await flush();
      expect(last.coordinator.node("gen-2")?.status).toBe("completed");
      expect(last.host.runs).toHaveLength(1);
      last.coordinator.close();

      const quiet = world(undefined, {}, dir);
      beginRoot(quiet, "gen-3", { botId: "chief", threadId: "other-chat" });
      quiet.coordinator.close();
      const rerun = world(undefined, {}, dir);
      rerun.host.outward = () => [];
      expect(rerun.coordinator.node("gen-3")).toMatchObject({ status: "queued", restart: "rerun", restarts: 1 });
      expect(rerun.coordinator.continuesAfterRestart("other-chat")).toBe(true);
      rerun.coordinator.tick();
      expect(rerun.host.runs.map(r => [r.node.id, r.composed.turn])).toEqual([["gen-3", "rerun"]]);
      await flush();
      expect(rerun.coordinator.node("gen-3")?.status).toBe("completed");
      rerun.coordinator.close();
    } finally {
      await removeTempDir(dir);
    }
  });

  it("answerNode answers a child parked on cards: the requester is woken needs_input, a typed line does not answer it, the card does; answerRoot is the same call", async () => {
    let parks = 0;
    const w = world((node) => node.botId === "builder" && parks++ === 0
      ? { ok: true, text: "Please connect GitHub.", evidence: { toolCalls: 2 }, cards: { question: "connect GitHub", ids: ["msg-c1"] } } : undefined);
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build it");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "connect GitHub", cards: ["msg-c1"], executions: 1 });
    expect(w.host.parks).toEqual([{ node: expect.objectContaining({ id: node.id, status: "waiting", cards: ["msg-c1"] }), question: "connect GitHub" }]);
    expect(w.coordinator.status("gen-1")!.inbox.map(i => [i.assignmentId, i.kind])).toEqual([[node.id, "needs_input"]]);
    expect(w.coordinator.parkedDirect("builder-work")).toBeUndefined();
    expect(w.coordinator.outstandingDirect("chief-chat").map(n => n.id)).toEqual([node.id]);
    expect(w.coordinator.awaitingAnswer("builder-work")).toBe(true);
    expect(w.coordinator.answer("builder-work", "typed while the card waits")).toBe(false);
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", cards: ["msg-c1"] });
    expect(w.coordinator.answerNode("ghost", CONNECTED)).toBe(false);
    expect(w.coordinator.answerNode("gen-1", CONNECTED)).toBe(false);
    expect(w.coordinator.answerNode(node.id, CONNECTED)).toBe(true);
    expect(w.coordinator.answerNode(node.id, CONNECTED)).toBe(false);
    expect(w.coordinator.answerRoot(node.id, CONNECTED)).toBe(false);
    w.coordinator.tick();
    const run = w.host.runs[1]!;
    expect(run.node).toMatchObject({ id: node.id, status: "running", executions: 2 });
    expect("cards" in run.node).toBe(false);
    expect(run.composed.turn).toBe("answered");
    expect(run.text.startsWith(`[From @chief (bot) · assignment ${node.id} for Milind · on their behalf at your level]`)).toBe(true);
    expect(run.text.endsWith('The person answered: "OpenMausBot connection update: the user securely connected GitHub. Continue the task.".')).toBe(true);
    expect(run.text).not.toContain("Your question was");
    await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", result: "builder done", executions: 2, reported: true });
    expect(w.host.reports.map(r => r.child.id)).toEqual([node.id]);
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node("gen-1")?.status).toBe("completed");
    expect(w.host.runs).toHaveLength(3);

    beginRoot(w, "gen-2", { botId: "chief", threadId: "other-chat" });
    w.coordinator.endTurn("gen-2", { ok: true, text: "", cards: { question: "Connect GitHub", ids: ["msg-r1"] } });
    expect(w.coordinator.parkedDirect("other-chat")?.id).toBe("gen-2");
    expect(w.coordinator.answerRoot("gen-2", CONNECTED)).toBe(true);
    expect(w.coordinator.answerNode("gen-2", CONNECTED)).toBe(false);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node("gen-2")).toMatchObject({ status: "completed", executions: 2 });
  });

  it("signals cleanup on a failed own-turn continuation without reporting or releasing during the wait", async () => {
    const w = world(() => ({ ok: false, text: "Provider setup failed before completion" }));
    const terminalRoots = new Set<string>();
    w.host.changed = (_groups, _threads, ids) => { for (const id of ids) terminalRoots.add(id); };
    beginRoot(w, "gen-1");
    w.coordinator.endTurn("gen-1", { ok: true, text: "half", cap: { note: "Step cap." } });
    expect(w.coordinator.node("gen-1")?.status).toBe("queued");
    expect(terminalRoots.size).toBe(0);
    w.coordinator.tick();
    expect(w.coordinator.node("gen-1")?.status).toBe("running");
    expect(terminalRoots.size).toBe(0);
    await flush();
    expect(w.coordinator.node("gen-1")?.status).toBe("failed");
    expect(w.host.reports).toEqual([]);
    expect([...terminalRoots]).toEqual(["gen-1"]);
  });

  it("the view carries a queued continuation (note, handoff path, count) and drops it once the turn is dispatched", async () => {
    expect(view(row({ continuation: { note: "Cap.", handoffPath: "/h/1.md", count: 2 } })).continuation).toEqual({ note: "Cap.", handoffPath: "/h/1.md", count: 2 });
    expect("continuation" in view(base)).toBe(false);
    const w = world();
    beginRoot(w, "gen-1");
    w.coordinator.endTurn("gen-1", { ok: true, text: "half", cap: { note: "The computer is taken.", } });
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "queued", continuation: { note: "The computer is taken.", count: 1 } });
    expect("handoffPath" in w.coordinator.node("gen-1")!.continuation!).toBe(false);
    w.coordinator.tick();
    expect("continuation" in w.coordinator.node("gen-1")!).toBe(false);
    expect(w.host.runs[0]!.composed.turn).toBe("continued");
  });
});

describe("RuntimeCoordinator: who answers a teammate's question", () => {
  /** A coordinator on the server's own limits, with a clock the test moves. */
  function clocked(script: Script) {
    const host = fakeHost(script);
    let at = 1_800_000_000_000;
    const coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host, now: () => at, log: () => {} });
    return { host, coordinator, logs: [], advance: (ms: number) => { at += ms; } } as World & { advance(ms: number): void };
  }
  const asks = (text: string): Script => (node, turn) =>
    node.botId === "builder" && !/answered|No answer was received/.test(turn) ? { ok: true, text } : undefined;

  it("keeps a question for the person waiting past 30 minutes, and days, on the server's own limits; the late answer still carries the work on", async () => {
    const w = clocked(asks("Checked the export.\nNEEDS INPUT: Which region should I deploy to?"));
    const { node } = send(w, chief, "gen-1", undefined, builder, "Deploy it");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "Which region should I deploy to?" });
    w.coordinator.tick(); await flush();
    for (const ms of [30 * 60_000 + 1, 6 * 60 * 60_000, 3 * 24 * 60 * 60_000]) {
      w.advance(ms);
      w.coordinator.tick(); await flush();
      expect(w.coordinator.node(node.id), `still waiting after ${ms} ms more`).toMatchObject({ status: "waiting", question: "Which region should I deploy to?" });
    }
    expect(w.host.reports).toEqual([]);
    expect(w.coordinator.answerNode(node.id, "eu-west")).toBe(true);
    w.coordinator.tick(); await flush();
    expect(w.host.runs.at(-1)?.text).toContain('The person answered: "eu-west".');
    expect(w.coordinator.node(node.id)?.status).toBe("completed");
  });

  it("at Full access hands the question to its requester, and goes on with the asker's default when the requester sends no answer", async () => {
    const w = world(asks("Two formats would work.\nNEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    w.host.levels.builder = { level: "full" };
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", decide: { default: "CSV" } });
    expect(w.host.parks.map(p => p.node.decide)).toEqual([{ default: "CSV" }]);
    w.coordinator.tick(); await flush();
    const resume = w.host.runs.find(run => run.node.id === "gen-1")!;
    expect(resume.text).toContain(`[From @builder (bot) · question on assignment ${node.id}: yours to answer · information only]\nIt asks: "CSV or Excel?". Its default: "CSV".`);
    expect(resume.text).not.toContain("waiting on Milind");
    w.coordinator.tick(); await flush();
    const answered = w.host.runs.filter(run => run.node.id === node.id).at(-1)!;
    expect(answered.node).toMatchObject({ answer: "CSV", answeredBy: { kind: "default" } });
    expect(answered.text).toContain('No answer was received (at this level the person is not asked): go on with your default, "CSV", and say in one plain line what you chose.');
    expect(w.coordinator.node(node.id)?.status).toBe("completed");
  });

  it("at Full access keeps a question about which of the person's accounts to use for the person, not its requester", async () => {
    const w = world(asks("No mail account is connected.\nNEEDS INPUT: Which email account should be connected — Gmail or another provider?\nDefault: Gmail"));
    w.host.levels.builder = { level: "full" };
    const { node } = send(w, chief, "gen-1", undefined, builder, "Get the mail working");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "Which email account should be connected — Gmail or another provider?\nDefault: Gmail" });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();
    w.coordinator.tick(); await flush();
    const resume = w.host.runs.find(run => run.node.id === "gen-1")!;
    expect(resume.text).toContain("waiting on Milind");
    expect(resume.text).toContain("Only Milind can answer it, there: do not answer it for them or pass an answer on.");
    expect(resume.text).not.toContain("yours to answer");
  });

  it("takes the requester's answer passed on by name over the default, and says which bot gave it", async () => {
    const w = world(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    w.host.levels.builder = { level: "full" };
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.answerNode(node.id, "Excel, the sheet is for finance", { kind: "bot", botId: "chief" })).toBe(true);
    w.coordinator.tick(); await flush();
    const answered = w.host.runs.filter(run => run.node.id === node.id).at(-1)!;
    expect(answered.node).toMatchObject({ answer: "Excel, the sheet is for finance", answeredBy: { kind: "bot", botId: "chief" } });
    expect(answered.text).toContain('@chief answered: "Excel, the sheet is for finance".');
  });

  it("puts only what the person alone can give to the person at Full access, and every question to the person below it", async () => {
    const full = world(asks("NEEDS INPUT: Please sign in to the bank portal so I can download the statement."));
    full.host.levels.builder = { level: "full" };
    const { node: signIn } = send(full, chief, "gen-1", undefined, builder, "Get the statement");
    ended(full, "gen-1");
    full.coordinator.tick(); await flush();
    expect(full.coordinator.node(signIn.id)?.status).toBe("waiting");
    expect(full.coordinator.node(signIn.id)?.decide).toBeUndefined();

    const ask = world(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    ask.host.levels.builder = { level: "ask" };
    const { node: asked } = send(ask, chief, "gen-1", undefined, builder, "Export the report");
    ended(ask, "gen-1");
    ask.coordinator.tick(); await flush();
    expect(ask.coordinator.node(asked.id)).toMatchObject({ status: "waiting", question: "CSV or Excel?\nDefault: CSV" });
    expect(ask.coordinator.node(asked.id)?.decide).toBeUndefined();
  });

  it("leaves a question whose words stayed in one person's private chat to that person at Full access", async () => {
    const w = world((node, turn) => node.botId === "builder" && !/answered|No answer was received/.test(turn)
      ? { ok: true, text: "NEEDS INPUT: builder has a question for Ada, in builder's chat with Ada.", privateQuestion: true } : undefined);
    w.host.levels.builder = { level: "full" };
    const { node } = send(w, chief, "gen-1", undefined, builder, "Sort her inbox");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "builder has a question for Ada, in builder's chat with Ada." });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();
  });

  it("puts a question to the person at Full access when an outside event started the work: its brief is not the person's authority", async () => {
    const w = world(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    w.host.levels.builder = { level: "full" };
    begun(w, chief, "gen-1", "A webhook asked for the export", { origin: undefined });
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "CSV or Excel?\nDefault: CSV" });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();
    expect(w.host.runs.find(run => run.node.id === node.id)?.text).toContain("If something genuinely needs Milind");
  });

  it("below Full access hands the question to the bot that handed the work on, when that bot could decide it itself, and asks the person when it sends no answer: the asker never goes on with its own default", async () => {
    const w = world(asks("Two formats would work.\nNEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    w.host.levels.builder = { level: "ask" };
    const asked: string[] = [];
    w.host.answersDelegates = (_node, _requester, level) => { asked.push(level); return true; };
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", decide: { default: "CSV" } });
    expect(w.host.parks.map(p => p.node.decide)).toEqual([{ default: "CSV" }]);
    w.coordinator.tick(); await flush();
    const resume = w.host.runs.find(run => run.node.id === "gen-1")!;
    expect(resume.text).toContain(`[From @builder (bot) · question on assignment ${node.id}: yours to answer · information only]\nIt asks: "CSV or Excel?". Its default: "CSV".`);
    expect(resume.text).toContain("Milind is not asked yet: answer it yourself");
    expect(resume.text).toContain("If you cannot tell, send nothing: it goes to Milind instead.");
    w.coordinator.tick(); await flush();
    expect(w.host.runs.filter(run => run.node.id === node.id), "the asker did not go on").toHaveLength(1);
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "Two formats would work.\nNEEDS INPUT: CSV or Excel?\nDefault: CSV".replace(/^[\s\S]*NEEDS INPUT: /, "") });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();
    expect(w.host.parks.map(p => p.node.decide), "parked again, on the person").toEqual([{ default: "CSV" }, undefined]);
    expect(w.coordinator.wentToPerson(node.id)).toBe("waiting");
    expect(w.coordinator.answerNode(node.id, "Excel")).toBe(true);
    expect(w.coordinator.wentToPerson(node.id), "the work moved on from that question").toBe("settled");
    w.coordinator.tick(); await flush();
    const answered = w.host.runs.filter(run => run.node.id === node.id).at(-1)!;
    expect(answered.text).toContain('The person answered: "Excel".');
    expect(w.coordinator.answerNode(node.id, "CSV", { kind: "bot", botId: "chief" }), "one answer, not two").toBe(false);
    expect(asked, "the host weighs the asker's level against the requester's own").toEqual(["ask"]);
  });

  it("below Full access asks the person once the bot that handed the work on has not answered within its wait, though it never took a turn for it; at Full access the question stays with that bot", async () => {
    const w = clocked(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    w.host.levels.builder = { level: "ask" };
    w.host.answersDelegates = () => true;
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", decide: { default: "CSV" } });
    w.advance(30 * 60_000);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)?.decide, "not before its wait is up").toEqual({ default: "CSV" });
    w.advance(1);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "CSV or Excel?\nDefault: CSV" });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();
    expect(w.host.parks.map(p => p.node.decide)).toEqual([{ default: "CSV" }, undefined]);
    expect(w.host.runs.filter(run => run.node.id === node.id)).toHaveLength(1);
    // The requester's turn ends later without an answer: the question is the person's already, and nothing more happens.
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting" });
    expect(w.host.parks).toHaveLength(2);

    const full = clocked(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    full.host.levels.builder = { level: "full" };
    const { node: atFull } = send(full, chief, "gen-1", undefined, builder, "Export the report");
    full.coordinator.tick(); await flush();
    full.advance(31 * 60_000);
    full.coordinator.tick(); await flush();
    expect(full.coordinator.node(atFull.id)?.decide).toEqual({ default: "CSV" });
  });

  it("below Full access puts a later question of the same work to the person once the bot that handed it on left one unanswered", async () => {
    let turns = 0;
    const w = world((node) => node.botId === "builder" ? { ok: true, text: ++turns === 1 ? "NEEDS INPUT: CSV or Excel?" : "NEEDS INPUT: Comma or semicolon?" } : undefined);
    w.host.levels.builder = { level: "ask" };
    w.host.answersDelegates = () => true;
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    for (let i = 0; i < 3; i++) { w.coordinator.tick(); await flush(); }
    expect(w.coordinator.wentToPerson(node.id)).toBe("waiting");
    expect(w.coordinator.answerNode(node.id, "CSV")).toBe(true);
    for (let i = 0; i < 3; i++) { w.coordinator.tick(); await flush(); }
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "Comma or semicolon?" });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();
  });

  it("takes that bot's own answer over the default, and says which bot gave it", async () => {
    const w = world(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    w.host.levels.builder = { level: "ask" };
    w.host.answersDelegates = () => true;
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.answerNode(node.id, "Excel, the sheet is for finance", { kind: "bot", botId: "chief" })).toBe(true);
    w.coordinator.tick(); await flush();
    const answered = w.host.runs.filter(run => run.node.id === node.id).at(-1)!;
    expect(answered.node).toMatchObject({ answer: "Excel, the sheet is for finance", answeredBy: { kind: "bot", botId: "chief" } });
    expect(answered.text).toContain('@chief answered: "Excel, the sheet is for finance".');
  });

  it("still puts what only the person can give, a question in work an outside event started, and the person's own question to the person", async () => {
    const signIn = world(asks("NEEDS INPUT: Please sign in to the bank portal so I can download the statement."));
    signIn.host.levels.builder = { level: "ask" };
    signIn.host.answersDelegates = () => true;
    const { node: onlyPerson } = send(signIn, chief, "gen-1", undefined, builder, "Get the statement");
    ended(signIn, "gen-1");
    signIn.coordinator.tick(); await flush();
    expect(signIn.coordinator.node(onlyPerson.id)?.status).toBe("waiting");
    expect(signIn.coordinator.node(onlyPerson.id)?.decide).toBeUndefined();

    const outside = world(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    outside.host.levels.builder = { level: "ask" };
    outside.host.answersDelegates = () => true;
    begun(outside, chief, "gen-1", "A webhook asked for the export", { origin: undefined });
    const { node: hooked } = send(outside, chief, "gen-1", undefined, builder, "Export the report");
    ended(outside, "gen-1");
    outside.coordinator.tick(); await flush();
    expect(hooked && outside.coordinator.node(hooked.id)?.decide).toBeUndefined();

    const own = world();
    own.host.answersDelegates = () => true;
    begun(own, chief, "gen-1");
    own.coordinator.endTurn("gen-1", { ok: true, text: "", cards: { question: "connect GitHub", ids: ["msg-c1"] } });
    expect(own.coordinator.node("gen-1")).toMatchObject({ status: "waiting", cards: ["msg-c1"] });
    expect(own.coordinator.node("gen-1")?.decide).toBeUndefined();
  });

  it("below Full access keeps what only the person may authorize with the person, though that bot answers its delegates' questions", async () => {
    const w = world(asks("NEEDS INPUT: May I publish this private report to our public website?\nDefault: Yes"));
    w.host.levels.builder = { level: "ask" };
    w.host.answersDelegates = () => true;
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting" });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();

    const full = world(asks("NEEDS INPUT: May I publish this private report to our public website?\nDefault: Yes"));
    full.host.levels.builder = { level: "full" };
    const { node: atFull } = send(full, chief, "gen-1", undefined, builder, "Export the report");
    ended(full, "gen-1");
    full.coordinator.tick(); await flush();
    expect(full.coordinator.node(atFull.id)?.decide).toEqual({ default: "Yes" });

    const outwardDefault = world(asks("NEEDS INPUT: How should I deliver the report?\nDefault: publish the report on our public website"));
    outwardDefault.host.levels.builder = { level: "ask" };
    outwardDefault.host.answersDelegates = () => true;
    const { node: pubDefault } = send(outwardDefault, chief, "gen-1", undefined, builder, "Export the report");
    ended(outwardDefault, "gen-1");
    outwardDefault.coordinator.tick(); await flush();
    expect(outwardDefault.coordinator.node(pubDefault.id)).toMatchObject({ status: "waiting", question: "How should I deliver the report?\nDefault: publish the report on our public website" });
    expect(outwardDefault.coordinator.node(pubDefault.id)?.decide).toBeUndefined();

    const emailDefault = world(asks("NEEDS INPUT: Which next step?\nDefault: Email the client"));
    emailDefault.host.levels.builder = { level: "ask" };
    emailDefault.host.answersDelegates = () => true;
    const { node: mailDefault } = send(emailDefault, chief, "gen-1", undefined, builder, "Export the report");
    ended(emailDefault, "gen-1");
    emailDefault.coordinator.tick(); await flush();
    expect(emailDefault.coordinator.node(mailDefault.id)?.decide).toBeUndefined();

    const personDefault = world(asks("NEEDS INPUT: Which account should I use?\nDefault: Sign in to the bank portal"));
    personDefault.host.levels.builder = { level: "ask" };
    personDefault.host.answersDelegates = () => true;
    const { node: loginDefault } = send(personDefault, chief, "gen-1", undefined, builder, "Export the report");
    ended(personDefault, "gen-1");
    personDefault.coordinator.tick(); await flush();
    expect(personDefault.coordinator.node(loginDefault.id)?.decide).toBeUndefined();

    const multilinePerson = world(asks("NEEDS INPUT: Which format? Default: CSV\nDefault: ask for the password"));
    multilinePerson.host.levels.builder = { level: "full" };
    const { node: multiSecret } = send(multilinePerson, chief, "gen-1", undefined, builder, "Export the report");
    ended(multilinePerson, "gen-1");
    multilinePerson.coordinator.tick(); await flush();
    expect(multilinePerson.coordinator.node(multiSecret.id)).toMatchObject({ status: "waiting", question: "Which format? Default: CSV\nDefault: ask for the password" });
    expect(multilinePerson.coordinator.node(multiSecret.id)?.decide).toBeUndefined();

    const multilineOutward = world(asks("NEEDS INPUT: Which format? Default: CSV\nDefault: Email the client"));
    multilineOutward.host.levels.builder = { level: "ask" };
    multilineOutward.host.answersDelegates = () => true;
    const { node: multiMail } = send(multilineOutward, chief, "gen-1", undefined, builder, "Export the report");
    ended(multilineOutward, "gen-1");
    multilineOutward.coordinator.tick(); await flush();
    expect(multilineOutward.coordinator.node(multiMail.id)).toMatchObject({ status: "waiting", question: "Which format? Default: CSV\nDefault: Email the client" });
    expect(multilineOutward.coordinator.node(multiMail.id)?.decide).toBeUndefined();

    const multilineOutwardFull = world(asks("NEEDS INPUT: Which format? Default: CSV\nDefault: Email the client"));
    multilineOutwardFull.host.levels.builder = { level: "full" };
    const { node: multiMailFull } = send(multilineOutwardFull, chief, "gen-1", undefined, builder, "Export the report");
    ended(multilineOutwardFull, "gen-1");
    multilineOutwardFull.coordinator.tick(); await flush();
    expect(multilineOutwardFull.coordinator.node(multiMailFull.id)?.decide).toEqual({ default: "CSV" });

    const apiDefault = world(asks("NEEDS INPUT: Which source?\nDefault: Call the API"));
    apiDefault.host.levels.builder = { level: "ask" };
    apiDefault.host.answersDelegates = () => true;
    const { node: callApi } = send(apiDefault, chief, "gen-1", undefined, builder, "Export the report");
    ended(apiDefault, "gen-1");
    apiDefault.coordinator.tick(); await flush();
    expect(apiDefault.coordinator.node(callApi.id)?.decide).toEqual({ default: "Call the API" });

    const fullOutwardDefault = world(asks("NEEDS INPUT: How should I deliver the report?\nDefault: publish the report on our public website"));
    fullOutwardDefault.host.levels.builder = { level: "full" };
    const { node: fullPubDefault } = send(fullOutwardDefault, chief, "gen-1", undefined, builder, "Export the report");
    ended(fullOutwardDefault, "gen-1");
    fullOutwardDefault.coordinator.tick(); await flush();
    expect(fullOutwardDefault.coordinator.node(fullPubDefault.id)?.decide).toEqual({ default: "publish the report on our public website" });
  });

  it("puts the next question to the person once a bot has answered one for this work, so two bots cannot ask each other in a circle", async () => {
    const w = world(node => node.botId === "builder" ? { ok: true, text: "NEEDS INPUT: CSV or Excel?\nDefault: CSV" } : undefined);
    w.host.levels.builder = { level: "ask" };
    w.host.answersDelegates = () => true;
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)?.decide).toEqual({ default: "CSV" });
    expect(w.coordinator.answeredByBot(node.id)).toBe(false);
    expect(w.coordinator.answerNode(node.id, "Excel", { kind: "bot", botId: "chief" })).toBe(true);
    expect(w.coordinator.answeredByBot(node.id)).toBe(true);
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "waiting", question: "CSV or Excel?\nDefault: CSV" });
    expect(w.coordinator.node(node.id)?.decide).toBeUndefined();
  });

it("counts a bot's answer to a live question card against the work, though the work itself goes on as it was", async () => {
const w = world(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
w.host.levels.builder = { level: "ask" };
w.host.answersDelegates = () => true;
const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
ended(w, "gen-1");
w.coordinator.tick(); await flush();
const before = w.coordinator.node(node.id);
expect(w.coordinator.answeredByBot(node.id)).toBe(false);
w.coordinator.recordBotAnswer(node.id, "chief");
expect(w.coordinator.answeredByBot(node.id)).toBe(true);
expect(w.coordinator.node(node.id)).toEqual(before);
});

  it("puts the question to the person when the bot that handed the work on is the asker itself, or is itself waiting on the person", async () => {
    const same = world((node, turn) => node.threadId === "chief-own" && !/answered|No answer was received/.test(turn)
      ? { ok: true, text: "NEEDS INPUT: CSV or Excel?\nDefault: CSV" } : undefined);
    same.host.levels.chief = { level: "ask" };
    same.host.answersDelegates = () => true;
    begun(same, chief, "gen-1");
    const { node: itself } = same.coordinator.enqueue(chief, "gen-1", undefined, { botId: "chief", threadId: "chief-own" }, "Export the report", { ownThread: true });
    ended(same, "gen-1");
    same.coordinator.tick(); await flush();
    expect(same.coordinator.node(itself.id)).toMatchObject({ status: "waiting", question: "CSV or Excel?\nDefault: CSV" });
    expect(same.coordinator.node(itself.id)?.decide).toBeUndefined();

    const waiting = world(asks("NEEDS INPUT: CSV or Excel?\nDefault: CSV"));
    waiting.host.levels.builder = { level: "ask" };
    waiting.host.answersDelegates = () => true;
    const { node: asked } = send(waiting, chief, "gen-1", undefined, builder, "Export the report");
    waiting.coordinator.endTurn("gen-1", { ok: true, text: "", cards: { question: "connect GitHub", ids: ["msg-c1"] } });
    waiting.coordinator.tick(); await flush();
    expect(waiting.coordinator.node("gen-1")).toMatchObject({ status: "waiting", cards: ["msg-c1"] });
    expect(waiting.coordinator.node(asked.id)?.decide).toBeUndefined();

    const unblocked = world((node) => node.botId === "builder" || node.id === "gen-1" ? "hold" : undefined);
    unblocked.host.levels.builder = { level: "ask" };
    unblocked.host.answersDelegates = () => true;
    const { node: unblockedChild } = send(unblocked, chief, "gen-1", undefined, builder, "Export the report");
    unblocked.coordinator.endTurn("gen-1", { ok: true, text: "", cards: { question: "connect GitHub", ids: ["msg-c1"] } });
    unblocked.coordinator.tick(); await flush();
    expect(unblocked.coordinator.node("gen-1")).toMatchObject({ status: "waiting", cards: ["msg-c1"] });
    expect(unblocked.coordinator.answerNode("gen-1", "Done")).toBe(true);
    unblocked.coordinator.tick(); await flush();
    expect(unblocked.coordinator.node("gen-1")).toMatchObject({ status: "running" });
    await unblocked.host.release(unblockedChild.id, { ok: true, text: "NEEDS INPUT: CSV or Excel?\nDefault: CSV" });
    expect(unblocked.coordinator.node(unblockedChild.id)?.decide).toEqual({ default: "CSV" });
  });

  it("lists the work a bot has parked, for an answer passed on to it", async () => {
    const w = world(asks("NEEDS INPUT: CSV or Excel?"));
    const { node } = send(w, chief, "gen-1", undefined, builder, "Export the report");
    ended(w, "gen-1");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.parkedFor("builder").map(n => n.id)).toEqual([node.id]);
    expect(w.coordinator.parkedFor("tester")).toEqual([]);
  });
});

describe("pace: how soon the host must tick", () => {
  it("is busy while a turn runs, parked while the work only waits on the person, idle once done; every write is announced", async () => {
    const host = fakeHost();
    const wrote = vi.fn();
    const w: World = { host, coordinator: new RuntimeCoordinator({ dataDir: ":memory:", host, wrote }), logs: [] };
    expect(w.coordinator.pace()).toBe("idle");
    begun(w, chief, "gen-1");
    expect(wrote).toHaveBeenCalled();
    expect(w.coordinator.pace()).toBe("busy");
    w.coordinator.endTurn("gen-1", { ok: true, text: "", cards: { question: "Approve the key", ids: ["msg-1"] } });
    expect(w.coordinator.pace()).toBe("parked");
    wrote.mockClear();
    expect(w.coordinator.answerRoot("gen-1", "The user approved the key.")).toBe(true);
    expect(wrote).toHaveBeenCalled();
    expect(w.coordinator.pace()).toBe("busy");
    w.coordinator.tick(); await flush();
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed" });
    expect(w.coordinator.pace()).toBe("idle");
  });
});

describe("a teammate that cannot start", () => {
  const CANNOT_START = "spawn /usr/local/bin/claude EAGAIN";

  const resumeAfter = async (result: HostTurnResult) => {
    const w = world((node) => node.botId === "builder" ? result : undefined);
    send(w, chief, "gen-1", undefined, builder, "Build it");
    ended(w, "gen-1");
    w.coordinator.tick();
    await flush();
    w.coordinator.tick();
    return w.host.runs.find(run => run.resumed)!.text;
  };

  it("resumes its requester told that the fault is the server's, with no suggestion to send the work again", async () => {
    const text = await resumeAfter({ ok: false, text: CANNOT_START, failure: { text: CANNOT_START } });
    expect(text).toContain("Work that failed here did not fail on the work itself: this server could not start another process. Sent again to any teammate on this server, it fails the same way");
    expect(text).not.toContain("rework=true");
  });

  it("names the teammate whose own setup failed, and leaves another teammate open", async () => {
    const text = await resumeAfter({ ok: false, text: "x", failure: { text: "", stopReason: "auth_required" } });
    expect(text).toMatch(/Work that failed on a teammate's own setup, not on the work: @[^:]+: its AI is signed out\. Sent to that teammate again it fails the same way; another teammate may do it/);
  });

  it("reads only the system's own failure words, never what the teammate said", async () => {
    const text = await resumeAfter({ ok: false, text: "The /orders endpoint returns 403 Forbidden, so I stopped." });
    expect(text).not.toContain("did not fail on the work itself");
    expect(text).not.toContain("own setup");
    expect(text).toContain("rework=true");
  });

  it("unattended work whose requester sends it again on every resume is stopped at the fifth failure: 4 resumed turns", async () => {
    const w = world();
    let reworks = 0;
    w.host.script = (node) => {
      if (node.botId === "builder") return { ok: false, text: CANNOT_START };
      reworks += 1;
      send(w, chief, "gen-1", undefined, builder, "Build it", { rework: true });
      return { ok: true, text: "sent again" };
    };
    begun(w, chief, "gen-1", undefined, { origin: { kind: "outside" } });
    send(w, chief, "gen-1", undefined, builder, "Build it");
    ended(w, "gen-1");
    for (let i = 0; i < 200; i++) { w.coordinator.tick(); await flush(); }

    expect(w.host.runs.filter(run => run.node.botId === "chief")).toHaveLength(4);
    expect(reworks).toBe(4);
    expect(w.coordinator.node("gen-1")).toMatchObject({ status: "failed", outcome: "budget",
      result: `5 hand-offs in a row failed, so this request was stopped. The last one: ${CANNOT_START}` });
    expect(w.host.reports.filter(report => report.child.id === "gen-1")).toHaveLength(1);
  });
});

describe("independent background reviews", () => {
  it("reviews each finished direct job once, carrying that report through a continuation", async () => {
    const w = world(() => "hold");
    w.host.chiefs.add(chief.threadId);
    try {
      const first = send(w, chief, "independent", undefined, builder, "Make catalog", { thread: "new" }).node;
      const second = send(w, chief, "independent", undefined, tester, "Check inventory", { thread: "new" }).node;
      ended(w, "independent");
      w.coordinator.tick();
      await flush();
      await w.host.release(first.id, { ok: true, text: "Catalog result" });
      w.coordinator.tick();
      await flush();
      const reviews = () => w.host.runs.filter(run => run.node.id === "independent");
      expect(reviews()).toHaveLength(1);
      expect(reviews()[0]!.text).toContain("Other results will arrive separately");
      expect(reviews()[0]!.text).toContain("Catalog result");
      expect(reviews()[0]!.composed.returnedReportIds).toEqual([first.id]);
      await w.host.release(second.id, { ok: true, text: "Inventory result" });
      await w.host.release("independent", { ok: true, text: "", cap: { note: "Continue checking the catalog" } });
      w.coordinator.tick();
      await flush();
      expect(reviews()).toHaveLength(2);
      expect(reviews()[1]!.text).toContain("Catalog result");
      expect(reviews()[1]!.text).not.toContain("Inventory result");
      expect(reviews()[1]!.composed.returnedReportIds).toEqual([first.id]);
      await w.host.release("independent", { ok: true, text: "Catalog verified" });
      w.coordinator.tick();
      await flush();
      expect(reviews()).toHaveLength(3);
      expect(reviews()[2]!.text).toContain("Inventory result");
      expect(reviews()[2]!.text).not.toContain("Catalog result");
      expect(reviews()[2]!.composed.returnedReportIds).toEqual([second.id]);
      await w.host.release("independent", { ok: true, text: "Inventory verified" });
      w.coordinator.tick();
      expect(w.coordinator.node("independent")?.status).toBe("completed");
      expect(reviews()).toHaveLength(3);
    } finally { w.coordinator.close(); }
  });

  it.each([true, false])("retains a joined review (Chief fan-out: %s)", async (isChief) => {
    const w = world(() => "hold");
    if (isChief) w.host.chiefs.add(chief.threadId);
    try {
      const options = isChief ? { fanOut: "one-call", thread: "new" as const } : { thread: "new" as const };
      const first = send(w, chief, "joint", undefined, builder, "First part", options).node;
      const second = send(w, chief, "joint", undefined, tester, "Second part", options).node;
      ended(w, "joint");
      w.coordinator.tick();
      await flush();
      await w.host.release(first.id, { ok: true, text: "First result" });
      w.coordinator.tick();
      expect(w.host.runs.filter(run => run.node.id === "joint")).toHaveLength(0);
      await w.host.release(second.id, { ok: true, text: "Second result" });
      w.coordinator.tick();
      await flush();
      const review = w.host.runs.find(run => run.node.id === "joint");
      expect(review?.text).toContain("First result");
      expect(review?.text).toContain("Second result");
      expect(review?.composed.returnedReportIds).toBeUndefined();
      await w.host.release("joint", { ok: true, text: "Verified both parts" });
    } finally { w.coordinator.close(); }
  });
});

it("continues the same assignment after it could not receive a live amendment", async () => {
  const w = world(node => node.botId === builder.botId ? "hold" : undefined);
  try {
    const { node: child } = send(w, chief, "amend-running", undefined, builder, "Build catalog");
    ended(w, "amend-running");
    w.coordinator.tick();
    await flush();
    expect(w.coordinator.amendAssignment(child.id, "Include returns")).toBe(true);
    await w.host.release(child.id, { ok: true, text: "Unamended answer", evidence: { okToolCalls: 0 } });
    expect(w.coordinator.node(child.id)?.status).toBe("queued");
    expect(w.coordinator.amendAssignment(child.id, "Exclude returns instead")).toBe(true);
    w.coordinator.tick();
    await flush();
    const turns = w.host.runs.filter(run => run.node.id === child.id);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.composed.turn).toBe("continued");
    expect(turns[1]?.text).toMatch(/"Include returns"\n"Exclude returns instead"/);
    expect(turns[1]?.text.match(/"Include returns"/g)).toHaveLength(1);
    expect(w.host.reports.some(report => report.child.id === child.id)).toBe(false);
    expect(w.coordinator.amendAssignment(child.id, "Keep a count of exclusions")).toBe(true);
    await w.host.release(child.id, { ok: true, text: "Interim", evidence: { okToolCalls: 0 } });
    w.coordinator.tick();
    await flush();
    expect(w.host.runs.filter(run => run.node.id === child.id).at(-1)?.text).toContain("Keep a count of exclusions");
    await w.host.release(child.id, { ok: true, text: "Counted exclusions" });
    w.coordinator.tick();
    await flush();
    expect(w.host.reports.filter(report => report.child.id === child.id).map(report => report.child.result)).toEqual(["Counted exclusions"]);
  } finally { w.coordinator.close(); }
});

it("resumes the selected review after a restart instead of losing it behind unrelated work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-chief-review-"));
  try {
    const before = world(() => "hold", {}, dir);
    before.host.chiefs.add(chief.threadId);
    const first = send(before, chief, "restart-review", undefined, builder, "Build catalog", { thread: "new" }).node;
    send(before, chief, "restart-review", undefined, tester, "Check inventory", { thread: "new" });
    ended(before, "restart-review");
    before.coordinator.tick(); await flush();
    await before.host.release(first.id, { ok: true, text: "CATALOG_PENDING_REVIEW" });
    before.coordinator.tick(); await flush();
    expect(before.host.runs.find(turn => turn.node.id === "restart-review")?.composed.returnedReportIds).toEqual([first.id]);
    send(before, chief, "restart-review", undefined, { botId: "scout", threadId: "scout-work" }, "Unrelated forecast", { thread: "new" });
    before.coordinator.close();
    const after = world(() => "hold", {}, dir);
    try {
      after.coordinator.tick(); await flush();
      const review = after.host.runs.find(turn => turn.node.id === "restart-review");
      expect(review?.composed.returnedReportIds).toEqual([first.id]);
      expect(review?.text).toContain("CATALOG_PENDING_REVIEW");
    } finally { after.coordinator.close(); }
  } finally { await removeTempDir(dir); }
});

describe("an interrupted assignment before its first action", () => {
  const exit = { ok: false, text: "engine exited", stalled: true, cleanEngineExit: true, evidence: { toolCalls: 0 } };

  it("continues the same assignment and reports once", async () => {
    const w = world(node => node.executions === 1 ? exit : "hold");
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)?.status).toBe("queued");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)?.recovering).toBe(true);
    w.coordinator.progress(builder.threadId);
    expect(w.coordinator.node(node.id)?.recovering).toBeUndefined();
    await w.host.release(node.id, { ok: true, text: "built" });
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", executions: 2 });
    expect(w.host.reports.filter(r => r.child.id === node.id)).toHaveLength(1);
  });

  it.each<[string, Partial<Outcome>]>([
    ["unknown activity", { evidence: {} }],
    ["a command", { evidence: { toolCalls: 0, commands: 1 } }],
    ["a changed file", { evidence: { toolCalls: 0, filesChanged: ["draft.md"] } }],
    ["a send", { evidence: { toolCalls: 0, outward: ["send"] } }],
    ["an unanswered approval", { approvalAsk: "Send now?" }],
    ["a silent engine", { cleanEngineExit: false }],
  ])("does not repeat work after %s", async (_, change) => {
    const w = world(() => ({ ...exit, ...change }));
    const { node } = send(w, chief, "gen-1", undefined, builder, "Build");
    w.coordinator.tick(); await flush();
    expect(w.coordinator.node(node.id)).toMatchObject({ status: "failed", executions: 1 });
    expect(w.host.runs).toHaveLength(1);
  });

  it("stops after one attempt and never retries a turn with tool calls", async () => {
    const w = world(node => node.botId === "builder" ? exit : { ...exit, evidence: { toolCalls: 1 } });
    const first = send(w, chief, "gen-1", undefined, builder, "Build").node;
    const second = send(w, chief, "gen-1", undefined, tester, "Check").node;
    for (let i = 0; i < 3; i++) { w.coordinator.tick(); await flush(); }
    expect(w.coordinator.node(first.id)).toMatchObject({ status: "failed", executions: 2 });
    expect(w.coordinator.node(second.id)).toMatchObject({ status: "failed", executions: 1 });
  });
});

it("does not resurrect a stopped recovery", async () => {
  const w = world(() => ({ ok: false, text: "engine exited", stalled: true, cleanEngineExit: true, evidence: { toolCalls: 0 } }));
  const { node } = send(w, chief, "gen-1", undefined, builder, "Build");
  w.coordinator.tick(); await flush();
  expect(w.coordinator.node(node.id)?.status).toBe("queued");
  w.coordinator.cancelDirect(builder.threadId);
  w.coordinator.tick(); await flush();
  expect(w.coordinator.node(node.id)).toMatchObject({ status: "cancelled", executions: 1 });
});

it("passes humanInChild through RuntimeCoordinator: sets humanIntervened on report, suppresses parent wake on completed, and still wakes on failure", async () => {
  const w = world();
  w.host.humanInChild = (child) => child.botId === "builder";
  const { node } = send(w, chief, "gen-1", undefined, builder, "Build");
  w.coordinator.endTurn("gen-1", { ok: true, text: "Sent to builder." });
  w.coordinator.tick(); await flush(); w.coordinator.tick();
  expect(w.host.runs.map(r => r.node.id)).toEqual([node.id]);
  expect(w.coordinator.node("gen-1")).toMatchObject({ status: "completed", outcome: "done", executions: 1 });
  expect(w.coordinator.node(node.id)).toMatchObject({ status: "completed", humanIntervened: true });
  expect(w.host.reports.find(r => r.child.id === node.id)?.child.humanIntervened).toBe(true);
  expect(w.coordinator.status("gen-1")!.inbox.map(i => i.assignmentId)).toEqual([node.id]);

  // Failed child still escalates and wakes parent even when humanInChild is true.
  const failWorld = world((n) => n.botId === "builder" ? { ok: false, text: "Build failed." } : { ok: true, text: "Handled failure." });
  failWorld.host.humanInChild = (child) => child.botId === "builder";
  const { node: failNode } = send(failWorld, chief, "gen-2", undefined, builder, "Build again");
  failWorld.coordinator.endTurn("gen-2", { ok: true, text: "Sent to builder." });
  failWorld.coordinator.tick(); await flush(); failWorld.coordinator.tick(); await flush(); failWorld.coordinator.tick();
  expect(failWorld.coordinator.node(failNode.id)).toMatchObject({ status: "failed", humanIntervened: true });
  expect(failWorld.coordinator.node("gen-2")).toMatchObject({ status: "completed", executions: 2 });
});
