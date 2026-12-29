import { describe, expect, it, vi } from "vitest";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { SteerOutcome } from "../contracts.ts";
import type { HandoffView } from "../coordinator.ts";
import type { Answerer } from "../runtime/types.ts";
import type { BotRecord, Message } from "../store.ts";
import { createQuestionRouting, type QuestionRoutingDeps } from "./question-routing.ts";

const bot = (id: string, name: string, extra: Partial<BotRecord> = {}) => ({ id, name, color: "teal", ...extra }) as BotRecord;
const FUCHS = bot("fuchs", "Fuchs", { chiefOfStaff: true });
const DACHS = bot("dachs", "Dachs");
const OTTER = bot("otter", "Otter");

function world(options: { live?: string[]; privateTo?: string; steer?: SteerOutcome | Error; takesAnswers?: boolean; unattended?: string[]; confined?: string[]; levels?: Record<string, ApprovalMode>; answeredByBot?: string[]; wentToPerson?: Record<string, "waiting" | "settled">; farSide?: string[]; patchesFail?: boolean; refuseAmendments?: boolean } = {}) {
  const threads = new Map<string, Message[]>();
  let ids = 0;
  const rows = (threadId: string) => threads.get(threadId) ?? [];
  const tasks: Record<string, Array<{ threadId: string; title: string; activity?: string; archivedAt?: number; openedBy?: { botId: string } }>> = { dachs: [
    { threadId: "work", title: "Fix" }, { threadId: "other-work", title: "Other" },
    // The person's own chats with Dachs, one archived, and a thread Fuchs opened on Dachs.
    { threadId: "chat", title: "Dachs", activity: "waiting-on-you" }, { threadId: "old-chat", title: "Old", activity: "waiting-on-you", archivedAt: 1 },
    { threadId: "chief-work", title: "Chief", activity: "waiting-on-you", openedBy: { botId: "fuchs" } }], fuchs: [{ threadId: "inbox", title: "Requests" }] };
  const store = {
    bot: (id: string) => [FUCHS, DACHS, OTTER].find((one) => one.id === id),
    groupByThread: () => undefined,
    tasks: (botId: string) => tasks[botId] ?? [],
    taskByThread: (botId: string, threadId: string) => (tasks[botId] ?? []).find((task) => task.threadId === threadId),
    messagesFor: rows,
    appendMessage: (threadId: string, message: Omit<Message, "id" | "at">) => {
      const full = { id: `m${++ids}`, at: 1_000 + ids, ...message } as Message;
      threads.set(threadId, [...rows(threadId), full]);
      return full;
    },
    patchMessage: (threadId: string, id: string, patch: Partial<Message>) => {
      if (options.patchesFail === true) throw new Error("database is locked");
      const list = rows(threadId);
      const at = list.findIndex((message) => message.id === id);
      list[at] = { ...list[at]!, ...patch };
      return list[at]!;
    },
  };
  const nodes = new Map<string, HandoffView>();
  const node = (over: Partial<HandoffView>): HandoffView => {
    const made = { id: "as_1", rootId: "root", parentId: "root", threadId: "work", botId: "dachs", key: "dachs", text: "Fix it", createdAt: 1_000,
      status: "waiting", result: "", reported: false, executions: 1, kind: "work", restarts: 0, mode: "work", reply: "resume", ...over } as HandoffView;
    nodes.set(made.id, made);
    return made;
  };
  nodes.set("root", { id: "root", rootId: "root", threadId: "inbox", botId: "fuchs", status: "waiting" } as HandoffView);
  const answeredNodes: Array<{ id: string; text: string; by: Answerer }> = [];
  const answeredLive: Array<{ threadId: string; requestId: string; text: string }> = [];
  const recorded: Array<{ id: string; botId: string }> = [];
  const settled: string[] = [];
  const steered: Array<{ threadId: string; text: string }> = [];
  const amendments: string[] = [];
  const deps: QuestionRoutingDeps = {
    handedInUnproven: () => {}, store: store as unknown as QuestionRoutingDeps["store"],
    active: () => [...nodes.values()],
    node: (id) => nodes.get(id),
    parkedFor: (botId) => [...nodes.values()].filter((one) => one.botId === botId && one.status === "waiting" && one.question !== undefined),
    answerNode: (id, text, by) => {
      const parked = nodes.get(id);
      if (!parked || parked.status !== "waiting") return false;
      answeredNodes.push({ id, text, by });
      nodes.set(id, { ...parked, status: "queued", question: undefined });
      return true;
    },
    live: (_threadId, requestId) => (options.live ?? []).includes(requestId),
    hasLive: (threadId) => (options.live ?? []).some((requestId) => rows(threadId).some((row) => row.card?.requestId === requestId)),
    unattended: (_botId, threadId) => (options.unattended ?? []).includes(threadId),
    answerLive: async (threadId, requestId, text) => { if (options.takesAnswers === false) return false; answeredLive.push({ threadId, requestId, text }); return true; },
    settleSignIns: (parked) => { settled.push(parked.id); },
    keptPrivate: (child, requester) => child.threadId === options.privateTo && requester.threadId !== options.privateTo,
    steer: async (threadId, text) => {
      steered.push({ threadId, text });
      if (options.steer instanceof Error) throw options.steer;
      return options.steer ?? "steered";
    },
    amendAssignment: (id, text) => {
      const work = nodes.get(id);
      if (!work || options.refuseAmendments) return false;
      amendments.push(text);
      nodes.set(id, { ...work, hasPendingAmendments: true });
      return true;
    },
    isolateAmendment: () => true,
    mayReach: (fromThreadId, toThreadId) => !(options.confined ?? []).includes(fromThreadId) || (options.confined ?? []).includes(toThreadId),
    answeredByBot: (id) => (options.answeredByBot ?? []).includes(id) || recorded.some((one) => one.id === id),
    wentToPerson: (id) => options.wentToPerson?.[id],
    recordBotAnswer: (id, botId) => { recorded.push({ id, botId }); },
    farSide: (threadId) => (options.farSide ?? []).includes(threadId),
    levelOf: (botId) => options.levels?.[botId] ?? "ask",
  };
  return { routing: createQuestionRouting(deps), store, rows, node, nodes, answeredNodes, answeredLive, recorded, settled, steered, amendments };
}

describe("at Full access a question asked with an ask tool", () => {
  it("is not asked in work the person started and a bot handed on: the bot takes its default or hands the choice to its requester", () => {
    const w = world();
    w.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(w.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "CSV or Excel?" }))
      .toBe("Not asked: at this level nobody is interrupted. Take the sensible default yourself, carry on, and say in one plain line what you chose. "
        + "If you truly cannot choose, end your turn with NEEDS INPUT:, the question and Default: your pick, and @Fuchs decides.");
  });

  it("still reaches the person when only they can give it, below Full access, in their own chat, in work an outside event started, and in work in their private chat", () => {
    const w = world();
    w.node({ status: "running" });
    expect(w.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "Please sign in to the bank portal" })).toBeUndefined();
    expect(w.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "Soll ich die Rechnung bezahlen?" })).toBeUndefined();
    // Below Full access, at a level above the requester's own (Fuchs runs at Ask here), Fuchs could not decide it either.
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "auto", question: "CSV or Excel?" })).toBeUndefined();
    expect(w.routing.notAsked({ botId: "dachs", threadId: "chat", level: "full", question: "CSV or Excel?" })).toBeUndefined();
    const hooked = world();
    hooked.node({ status: "running", origin: { kind: "outside" } });
    expect(hooked.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "CSV or Excel?" })).toBeUndefined();
    const theirs = world({ privateTo: "work" });
    theirs.node({ status: "running", origin: { kind: "user", request: "Sort my inbox" } });
    expect(theirs.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "CSV or Excel?" })).toBeUndefined();
  });
});

describe("below Full access a question asked with an ask tool", () => {
  it("goes to the bot that handed the work on when it could decide it itself, and still reaches the person for what only they can give, in their private chat, and in work an outside event started", () => {
    const w = world({});
    w.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel?" }))
      .toBe("Not asked: @Fuchs handed you this work and decides this, not the person. End your turn with NEEDS INPUT: and this same question word for word, then Default: your pick, "
        + "and @Fuchs answers it; do only what does not depend on the answer first.");
    expect(w.routing.decider("dachs", "work")).toBe("Fuchs");
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Please sign in to the bank portal" })).toBeUndefined();
    const theirs = world({ privateTo: "work" });
    theirs.node({ status: "running", origin: { kind: "user", request: "Sort my inbox" } });
    expect(theirs.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel?" })).toBeUndefined();
    const hooked = world({});
    hooked.node({ status: "running", origin: { kind: "outside" } });
    expect(hooked.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel?" })).toBeUndefined();
  });

  it("keeps an MCP elicitation form and a payment request on the person's card", () => {
    const w = world({});
    w.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    const form = { botId: "dachs", threadId: "work", question: "Which format?", asks: [{ question: "Which format?", options: [] }] };
    expect(w.routing.notAsked({ ...form, level: "ask", tool: "mcp__notion" })).toBeUndefined();
    expect(w.routing.notAsked({ ...form, level: "full", tool: "mcp__notion" })).toBeUndefined();
    expect(w.routing.notAsked({ ...form, level: "ask", tool: "mcp" })).toBeUndefined();
    expect(w.routing.notAsked({ ...form, level: "full", tool: "ask_user" })).not.toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Should I wire the money?" })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask",
      question: "Should I, after checking the final figures with the finance team and confirming the address with our contact, send the report to the client?" })).toBeUndefined();
  });

  it("keeps a request that answers with one of its own options on the person's card when it parsed into no questions, and leaves a parsed ask to the bot", () => {
    const w = world({});
    w.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "", choices: ["Blue", "Green"] })).toBeUndefined();
    expect(w.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "", choices: ["Blue", "Green"] })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Which format?", choices: ["CSV", "Excel"],
      asks: [{ question: "Which format?", options: [{ label: "CSV" }, { label: "Excel" }] }] })).not.toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Which color?", choices: [] })).not.toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Which color?" })).not.toBeUndefined();
  });

  it("reaches the person when the bot that handed the work on is the asker, has ended, waits on a question or a card itself, or already answered this work once, and in a turn driven from the far side", () => {
    const ask = { botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel?", tool: "ask_user" } as const;
    const itself = world({});
    itself.node({ status: "running", botId: "fuchs", origin: { kind: "user", request: "Export the report" } });
    expect(itself.routing.notAsked({ ...ask, botId: "fuchs" })).toBeUndefined();

    const ended = world({});
    ended.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    ended.nodes.get("root")!.status = "completed";
    expect(ended.routing.notAsked(ask)).toBeUndefined();

    const parked = world({});
    parked.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    parked.nodes.get("root")!.question = "Which account should I use?";
    expect(parked.routing.notAsked(ask)).toBeUndefined();

    const card = world({ live: ["r1"] });
    card.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    card.store.appendMessage("inbox", { role: "bot", kind: "options", text: "Soll ich?", card: { title: "Your bot has a question", subtitle: "Soll ich?", options: [], requestId: "r1", requestType: "question" } });
    expect(card.routing.notAsked(ask)).toBeUndefined();

    const answered = world({ answeredByBot: ["as_1"] });
    answered.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(answered.routing.notAsked(ask)).toBeUndefined();

    const far = world({ farSide: ["work"] });
    far.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(far.routing.notAsked(ask)).toBeUndefined();

    const confined = world({ confined: ["inbox"] });
    confined.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(confined.routing.notAsked(ask)).toBeUndefined();
  });

  it("goes to that bot only up to its own level: never for an asker that runs with more than it may do without the person", () => {
    const ask = { botId: "dachs", threadId: "work", question: "CSV or Excel?", tool: "ask_user" } as const;
    const lower = world({ levels: { fuchs: "ask" } });
    lower.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(lower.routing.notAsked({ ...ask, level: "auto" })).toBeUndefined();
    expect(lower.routing.notAsked({ ...ask, level: "edits" })).toBeUndefined();
    expect(lower.routing.notAsked({ ...ask, level: "custom" })).toBeUndefined();
    expect(lower.routing.notAsked({ ...ask, level: "ask" })).toMatch(/^Not asked: @Fuchs handed you this work/);
    const higher = world({ levels: { fuchs: "full" } });
    higher.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(higher.routing.notAsked({ ...ask, level: "auto" })).toMatch(/^Not asked: @Fuchs handed you this work/);
    expect(higher.routing.notAsked({ ...ask, level: "custom" })).toBeUndefined();
    expect(higher.routing.notAsked({ ...ask, level: "auto", question: "Would you like me to email the client?" })).toBeUndefined();
  });

  it("reaches the person for a later entry of one ask that only they can answer, for an ask that takes only its own options, and below Full access for what only they may authorize", () => {
    const later = world({});
    later.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(later.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel? (+1 more question)",
      asks: [{ question: "CSV or Excel?", options: [] }, { question: "Please sign in to the bank portal", options: [] }] })).toBeUndefined();

    const fixed = world({});
    fixed.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(fixed.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Which color?",
      asks: [{ question: "Which color?", options: [{ label: "Blue" }, { label: "Green" }], custom: false }] })).toBeUndefined();
    expect(fixed.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "Which color?",
      asks: [{ question: "Which color?", options: [{ label: "Blue" }, { label: "Green" }], custom: false }] })).toBeUndefined();

    const outward = world({});
    outward.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(outward.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "May I publish this private report to our public website?" })).toBeUndefined();
    expect(outward.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Would you like me to email the client?" })).toBeUndefined();
    expect(outward.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "May I publish this private report to our public website?" })).not.toBeUndefined();
    expect(outward.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "Would you like me to email the client?" })).not.toBeUndefined();
    expect(outward.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "The report is ready to send; CSV or Excel?" })).not.toBeUndefined();
  });

  it("reaches the person for what an option offers that only they can give or authorize, and leaves ordinary format choices to the bot", () => {
    const w = world({});
    w.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "How should I proceed?",
      asks: [{ question: "How should I proceed?", options: [{ label: "Publish the private report", description: "Put it on our public website" }, { label: "Keep it local" }] }] })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "How should I proceed?",
      asks: [{ question: "How should I proceed?", options: [{ label: "Send the report by email" }, { label: "Keep it local" }] }] })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "How should I proceed?",
      asks: [{ question: "How should I proceed?", options: [{ label: "Keep it local", description: "Email the client a copy" }] }] })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "How should I proceed?",
      asks: [{ question: "How should I proceed?", options: [{ label: "Email the client" }, { label: "Keep it local" }] }] })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "How should I proceed?",
      asks: [{ question: "How should I proceed?", options: [{ label: "Call the client" }, { label: "Keep it local" }] }] })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "How should I proceed?",
      asks: [{ question: "How should I proceed?", options: [{ label: "Keep it local", description: "Sign in to the bank portal first" }] }] })).toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Which data source?",
      asks: [{ question: "Which data source?", options: [{ label: "Call the API" }, { label: "Use the local cache" }] }] })).not.toBeUndefined();
    expect(w.routing.notAsked({ tool: "ask_user", botId: "dachs", threadId: "work", level: "ask", question: "Which format?",
      asks: [{ question: "Which format?", options: [{ label: "CSV", description: "One row per line" }, { label: "Excel" }] }] })).not.toBeUndefined();
  });

  it("falls back to the person's card if reading active work throws", () => {
    const broken = createQuestionRouting({
      store: { bot: () => FUCHS, tasks: () => [], messagesFor: () => [], patchMessage: () => { throw new Error("unused"); }, appendMessage: () => { throw new Error("unused"); }, taskByThread: () => undefined, groupByThread: () => undefined },
      active: () => { throw new Error("store unavailable"); },
      node: () => undefined, parkedFor: () => [], answerNode: () => false, live: () => false, hasLive: () => false,
      unattended: () => false, answerLive: async () => false, settleSignIns: () => {}, keptPrivate: () => false,
      steer: async () => "refused", amendAssignment: () => false, isolateAmendment: () => false, mayReach: () => true, handedInUnproven: () => {}, answeredByBot: () => false, wentToPerson: () => undefined,
      recordBotAnswer: () => {}, farSide: () => false, levelOf: () => "full",
    });
    expect(broken.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "CSV or Excel?" })).toBeUndefined();
  });

  it("keeps a set of questions on its card, however ordinary: one unstructured line is filed against no question of a set", () => {
    const w = world({});
    w.node({ status: "running", origin: { kind: "user", request: "Export the report" } });
    const set = { botId: "dachs", threadId: "work", question: "Which format? · Which region?",
      asks: [{ question: "Which format?", options: [] }, { question: "Which region?", options: [] }] };
    expect(w.routing.notAsked({ tool: "ask_user", ...set, level: "ask" })).toBeUndefined();
    expect(w.routing.notAsked({ ...set, level: "full" })).toBeUndefined();
    expect(w.routing.notAsked({ botId: "dachs", threadId: "work", level: "full", question: "Which format?", asks: [{ question: "Which format?", options: [] }] })).not.toBeUndefined();
  });
});

describe("the kind of request an ask is", () => {
  const ask = { botId: "dachs", threadId: "work", question: "CSV or Excel?" } as const;
  const running = (options: Parameters<typeof world>[0] = {}) => {
    const w = world(options);
    w.node({ status: "running", startedAt: 1_000, origin: { kind: "user", request: "Export the report" } });
    return w;
  };

  it("comes from the request, not its words: below Full access only one plain question from a known question tool goes to the bot that handed the work on", () => {
    const w = running();
    expect(w.routing.notAsked({ ...ask, level: "ask", tool: "ask_user" })).toMatch(/^Not asked: @Fuchs handed you this work/);
    expect(w.routing.notAsked({ ...ask, level: "ask", tool: "AskUserQuestion", asks: [{ question: "CSV or Excel?", options: [{ label: "CSV" }, { label: "Excel" }] }] }))
      .toMatch(/^Not asked: @Fuchs handed you this work/);
    // An engine's own prompt under a name no question tool has, or none at all: its type is unknown, so the person answers it.
    expect(w.routing.notAsked({ ...ask, level: "ask", tool: "Pick an export format" })).toBeUndefined();
    expect(w.routing.notAsked({ ...ask, level: "ask" })).toBeUndefined();
    expect(w.routing.notAsked({ ...ask, level: "full", tool: "Pick an export format" })).toMatch(/^Not asked: at this level nobody is interrupted/);
  });

  it("keeps what the request's shape gives to the person on their card at every level, in any language", () => {
    const w = running();
    for (const level of ["ask", "full"] as const) {
      expect(w.routing.notAsked({ ...ask, level, tool: "ask_user", declinable: true })).toBeUndefined();
      expect(w.routing.notAsked({ ...ask, level, tool: "ask_user", requiresExplicitApproval: true })).toBeUndefined();
      expect(w.routing.notAsked({ ...ask, level, tool: "mcp__stripe" })).toBeUndefined();
      expect(w.routing.notAsked({ ...ask, level, tool: "GMAIL_SEND_EMAIL", question: "¿Lo mando así?" })).toBeUndefined();
      expect(w.routing.notAsked({ ...ask, level, tool: "STRIPE_CREATE_PAYMENT", question: "Fortfahren?" })).toBeUndefined();
    }
  });

  it("keeps an ask on the person's card below Full access once the asking turn tried a tool that sends, posts or pays, however it is worded", () => {
    const sent = running();
    sent.store.appendMessage("work", { role: "bot", kind: "activity", tool: { name: "mcp__composio__GMAIL_SEND_EMAIL", itemId: "t1", ok: false } });
    expect(sent.routing.notAsked({ ...ask, level: "ask", tool: "ask_user", question: "¿Formato?" })).toBeUndefined();
    expect(sent.routing.notAsked({ ...ask, level: "full", tool: "ask_user", question: "¿Formato?" })).not.toBeUndefined();
    const read = running();
    read.store.appendMessage("work", { role: "bot", kind: "activity", tool: { name: "mcp__composio__GMAIL_FETCH_EMAILS", itemId: "t1", ok: true } });
    // A line that only names a send (a notice, not a tool the turn ran) says nothing about what the turn did.
    read.store.appendMessage("work", { role: "bot", kind: "activity", tool: { name: "Asked Fuchs, not you: send it?", ok: true } });
    expect(read.routing.notAsked({ ...ask, level: "ask", tool: "ask_user" })).not.toBeUndefined();
  });

  it("lets the question a turn ends on go to the bot that handed the work on only when that very turn asked it with a question tool", () => {
    const typed = running();
    const node = typed.nodes.get("as_1")!, requester = typed.nodes.get("root")!;
    expect(typed.routing.answersDelegates(node, requester, "ask", "CSV or Excel?"), "a NEEDS INPUT line alone has no type").toBe(false);

    const asked = running();
    const work = asked.nodes.get("as_1")!, parent = asked.nodes.get("root")!;
    expect(asked.routing.notAsked({ ...ask, level: "ask", tool: "ask_user" })).not.toBeUndefined();
    expect(asked.routing.answersDelegates(work, parent, "ask", "csv or  Excel")).toBe(true);
    expect(asked.routing.answersDelegates(work, parent, "ask", "CSV or Excel?"), "once per ask").toBe(false);
    expect(asked.routing.notAsked({ ...ask, level: "ask", tool: "ask_user" })).not.toBeUndefined();
    expect(asked.routing.answersDelegates({ ...work, executions: 2 }, parent, "ask", "CSV or Excel?"), "a later turn of the same work").toBe(false);

    const other = running();
    expect(other.routing.notAsked({ ...ask, level: "ask", tool: "ask_user" })).not.toBeUndefined();
    expect(other.routing.answersDelegates(other.nodes.get("as_1")!, other.nodes.get("root")!, "ask", "¿Lo mando al cliente?"),
      "another question than the one asked is the person's").toBe(false);

    const unknown = running();
    expect(unknown.routing.notAsked({ ...ask, level: "ask", tool: "Pick an export format" })).toBeUndefined();
    expect(unknown.routing.answersDelegates(unknown.nodes.get("as_1")!, unknown.nodes.get("root")!, "ask", "CSV or Excel?")).toBe(false);

    const full = running();
    expect(full.routing.notAsked({ ...ask, level: "full", tool: "ask_user" })).not.toBeUndefined();
    expect(full.routing.answersDelegates(full.nodes.get("as_1")!, full.nodes.get("root")!, "ask", "CSV or Excel?"), "Full access marks nothing").toBe(false);
  });

  it("goes to the person, not the bot that handed the work on, once that bot left a question of this work unanswered", () => {
    const w = running({ wentToPerson: { as_1: "settled" } });
    expect(w.routing.notAsked({ ...ask, level: "ask", tool: "ask_user" })).toBeUndefined();
  });
});

describe("a question that went to the person because the bot that handed the work on left it unanswered", () => {
  const parked = (w: ReturnType<typeof world>) => {
    const node = w.node({ question: "Welche Formulierung?" });
    w.store.appendMessage("work", { role: "bot", kind: "options", text: "Welche Formulierung?", card: { title: "Your bot has a question", subtitle: "Welche Formulierung?", options: [], requestId: `needs-input-${node.id}-1`, requestType: "question" } });
    return node;
  };

  it("takes that bot's late answer while it still waits, once: the first answer wins", async () => {
    const w = world({ wentToPerson: { as_1: "waiting" } });
    const node = parked(w);
    const turn = { id: "root", carrying: [node.id] } as HandoffView;
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: turn, target: DACHS, message: "Kurz" })).toMatchObject({ outcome: "injected", requestId: node.id });
    expect(w.answeredNodes).toEqual([{ id: node.id, text: "Kurz", by: { kind: "bot", botId: "fuchs" } }]);
    expect(w.rows("work")[0]!.card).toMatchObject({ answered: "answer", answeredText: "Kurz", answeredBy: { kind: "bot", name: "Fuchs" } });
  });

  it("refuses that bot's late answer once the person answered: nothing is steered into the work that carries on, and no new work starts", async () => {
    const w = world({ wentToPerson: { as_1: "settled" } });
    const node = parked(w);
    w.nodes.set(node.id, { ...w.nodes.get(node.id)!, status: "running", question: undefined });
    const turn = { id: "root", carrying: [node.id] } as HandoffView;
    for (const send of [{}, { answers: node.id }, { threadId: "work" }]) {
      const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: turn, target: DACHS, message: "Kurz", ...send });
      expect(receipt).toMatchObject({ outcome: "failed", threadId: "work" });
      expect(receipt?.detail).toBe("Dachs's question went to the person because it was not answered in time, and it was answered there; nothing was sent");
    }
    expect(w.answeredNodes).toEqual([]);
    expect(w.steered).toEqual([]);
  });

  it("does not let that bot's late answer settle a later question the work parked on since", async () => {
    const w = world({ wentToPerson: { as_1: "settled" } });
    const node = parked(w);
    w.nodes.set(node.id, { ...w.nodes.get(node.id)!, question: "Welche Schriftart?" });
    const turn = { id: "root", carrying: [node.id] } as HandoffView;
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: turn, target: DACHS, message: "Kurz" })).toMatchObject({ outcome: "failed" });
    expect(w.answeredNodes).toEqual([]);
  });

  it("leaves a later turn's message into that work alone: only the turn that carried the question is held back", async () => {
    const w = world({ wentToPerson: { as_1: "settled" } });
    const node = parked(w);
    w.nodes.set(node.id, { ...w.nodes.get(node.id)!, status: "running", question: undefined });
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: { id: "root-2" } as HandoffView, target: DACHS, message: "Prüf auch die Tests", threadId: "work" }))
      .toMatchObject({ outcome: "injected", threadId: "work" });
    expect(w.steered).toHaveLength(1);
  });
});

describe("a bot's answer to a live question card", () => {
  const asks = (w: ReturnType<typeof world>) =>
    w.store.appendMessage("work", { role: "bot", kind: "options", text: "Soll ich?", card: { title: "Your bot has a question", subtitle: "Soll ich?", options: ["Ja", "Nein"], requestId: "req-1", requestType: "question" } });

  it("counts against the work once the turn took it, so a later question in the same work still reaches the person", async () => {
    const ask = { botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel?", tool: "ask_user" } as const;
    const w = world({ live: ["req-1"] });
    w.node({ id: "as_live", status: "running", origin: { kind: "user", request: "Export the report" } });
    asks(w);
    expect(w.routing.notAsked(ask)).not.toBeUndefined();
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Ja", answers: "as_live" })).toMatchObject({ outcome: "injected", requestId: "as_live" });
    expect(w.recorded).toEqual([{ id: "as_live", botId: "fuchs" }]);
    expect(w.routing.notAsked(ask)).toBeUndefined();
  });

  it("counts for nothing when the turn did not take the answer", async () => {
    const ask = { botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel?", tool: "ask_user" } as const;
    const w = world({ live: ["req-1"], takesAnswers: false });
    w.node({ id: "as_live", status: "running", origin: { kind: "user", request: "Export the report" } });
    asks(w);
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Ja", answers: "as_live" })).toMatchObject({ outcome: "failed" });
    expect(w.recorded).toEqual([]);
    expect(w.routing.notAsked(ask)).not.toBeUndefined();
  });

  it("counts once the turn took the answer, though updating the card then fails", async () => {
    const ask = { botId: "dachs", threadId: "work", level: "ask", question: "CSV or Excel?", tool: "ask_user" } as const;
    const w = world({ live: ["req-1"], patchesFail: true });
    w.node({ id: "as_live", status: "running", origin: { kind: "user", request: "Export the report" } });
    asks(w);
    await expect(w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Ja", answers: "as_live" })).rejects.toThrow("database is locked");
    expect(w.recorded).toEqual([{ id: "as_live", botId: "fuchs" }]);
    expect(w.routing.notAsked(ask)).toBeUndefined();
  });
});

describe("an answer passed on by another bot", () => {
  const parked = (w: ReturnType<typeof world>, over: Partial<HandoffView> = {}) => {
    const node = w.node({ question: "Welche Formulierung?", ...over });
    w.store.appendMessage(node.threadId, { role: "bot", kind: "options", text: "Welche Formulierung?", card: { title: "Your bot has a question", subtitle: "Welche Formulierung?", options: [], requestId: `needs-input-${node.id}-1`, requestType: "question" } });
    return node;
  };

  it("answers the question it names, from any conversation, and the card says which bot answered", async () => {
    const w = world();
    const node = parked(w);
    const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Marco sagt: kurz und freundlich", answers: node.id });
    expect(receipt).toMatchObject({ botId: "dachs", outcome: "injected", threadId: "work", requestId: node.id });
    expect(receipt?.detail).toContain('answered its question "Welche Formulierung?"');
    expect(w.answeredNodes).toEqual([{ id: node.id, text: "Marco sagt: kurz und freundlich", by: { kind: "bot", botId: "fuchs" } }]);
    expect(w.rows("work")[0]!.card).toMatchObject({ answered: "answer", answeredText: "Marco sagt: kurz und freundlich", answeredBy: { kind: "bot", name: "Fuchs" } });
    expect(w.rows("inbox").map((row) => row.tool?.name)).toEqual(["Answered Dachs's question"]);
  });

  it("answers the question the sender's own turn was resumed with, without naming it", async () => {
    const w = world();
    const node = parked(w);
    const turn = { id: "root", carrying: [node.id] } as HandoffView;
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: turn, target: DACHS, message: "Excel" })).toMatchObject({ outcome: "injected" });
    expect(w.answeredNodes.map((one) => one.text)).toEqual(["Excel"]);
  });

  it("leaves a carried question alone when the sender chose another thread itself, and still answers it unnamed when it chose none", async () => {
    const w = world();
    const node = parked(w);
    const turn = { id: "root", carrying: [node.id] } as HandoffView;
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: turn, target: DACHS, message: "Also check the tests.", threadId: "other-work", selected: true })).toBeUndefined();
    expect(w.answeredNodes).toEqual([]);
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: turn, target: DACHS, message: "Excel", threadId: "other-work" })).toMatchObject({ outcome: "injected", requestId: node.id });
    expect(w.answeredNodes.map((one) => one.text)).toEqual(["Excel"]);
  });

  it("takes the requester's message to the thread its earlier work waits in as the answer, in a later turn and unnamed", async () => {
    const w = world();
    const node = parked(w);
    const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: { id: "root-2" } as HandoffView, target: DACHS, message: "Kurz und freundlich", threadId: "work" });
    expect(receipt).toMatchObject({ outcome: "injected", threadId: "work", requestId: node.id });
    expect(w.answeredNodes).toEqual([{ id: node.id, text: "Kurz und freundlich", by: { kind: "bot", botId: "fuchs" } }]);
    expect(w.rows("work")[0]!.card).toMatchObject({ answered: "answer", answeredText: "Kurz und freundlich", answeredBy: { kind: "bot", name: "Fuchs" } });
  });

  it("takes nothing for an answer sent to another thread, by a bot that did not hand the work on, in the turn that handed it out, or once its requester ended", async () => {
    const send = async (w: ReturnType<typeof world>, over: { sender?: BotRecord; threadId?: string; sentThisTurn?: ReadonlySet<string> }) =>
      w.routing.relay({ sender: over.sender ?? FUCHS, senderThreadId: "inbox", target: DACHS, message: "Neue Aufgabe: prüf das Logo",
        ...(over.threadId !== undefined ? { threadId: over.threadId } : {}), ...(over.sentThisTurn ? { sentThisTurn: over.sentThisTurn } : {}) });
    const w = world();
    const node = parked(w);
    expect(await send(w, {})).toBeUndefined();
    expect(await send(w, { threadId: "other-work" })).toBeUndefined();
    expect(await send(w, { sender: OTTER, threadId: "work" })).toBeUndefined();
    expect(await send(w, { threadId: "work", sentThisTurn: new Set([node.id]) })).toBeUndefined();
    w.nodes.set("root", { ...w.nodes.get("root")!, status: "cancelled" });
    expect(await send(w, { threadId: "work" })).toBeUndefined();
    expect(w.answeredNodes).toEqual([]);
    expect(w.rows("work")[0]!.card!.answered).toBeUndefined();
  });

  it("does not take the requester's later message for a sign-in only the person can do", async () => {
    const w = world();
    w.store.appendMessage("work", { role: "bot", kind: "signin", text: "Sign in", signIn: { url: "https://notion.so", site: "notion.so", place: "browser" } });
    w.node({ question: "Waiting on the person: sign in to notion.so", cards: ["m1"] });
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Prüf auch die Unterseiten", threadId: "work" })).toBeUndefined();
    expect(w.answeredNodes).toEqual([]);
    expect(w.settled).toEqual([]);
  });

  it("refuses a teammate's answer to which of the person's own accounts to use: only the person settles it, where it was asked", async () => {
    const w = world();
    const node = parked(w, { question: "Which email account should be connected — Gmail or another provider?" });
    const named = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Gmail, the person's address", answers: node.id });
    expect(named).toMatchObject({ botId: "dachs", outcome: "failed" });
    expect(named?.detail).toContain("only the person can answer");
    // Unnamed too: from the turn that was resumed with it, and to the thread the requester's earlier work waits in.
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: { id: "root", carrying: [node.id] } as HandoffView, target: DACHS, message: "Gmail" }))
      .toMatchObject({ outcome: "failed" });
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", senderNode: { id: "root-2" } as HandoffView, target: DACHS, message: "Gmail", threadId: "work" }))
      .toMatchObject({ outcome: "failed" });
    expect(w.answeredNodes).toEqual([]);
    expect(w.rows("work")[0]!.card?.answered).toBeUndefined();
  });

  it("refuses a teammate's answer when a multi-line Default hides a person-only ask", async () => {
    const w = world();
    const node = parked(w, { question: "Which format? Default: CSV\nDefault: ask for the password" });
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "CSV", answers: node.id }))
      .toMatchObject({ botId: "dachs", outcome: "failed" });
    expect(w.answeredNodes).toEqual([]);
  });

  it("answers the question card the turn of the requester's earlier work waits on, from a later turn, unnamed", async () => {
    const w = world({ live: ["req-1"] });
    w.node({ id: "as_live", status: "running" });
    w.store.appendMessage("work", { role: "bot", kind: "options", text: "Soll ich?", card: { title: "Your bot has a question", subtitle: "Soll ich?", options: ["Ja", "Nein"], requestId: "req-1", requestType: "question" } });
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Ja", threadId: "work" })).toMatchObject({ outcome: "injected", requestId: "as_live" });
    expect(w.answeredLive).toEqual([{ threadId: "work", requestId: "req-1", text: "@Fuchs answered: Ja" }]);
    expect(w.steered).toEqual([]);
  });

  it("refuses an answer to work that no longer asks, saying how to send it as work instead", async () => {
    const w = world();
    const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "kurz", answers: "as_gone" });
    expect(receipt).toMatchObject({ outcome: "failed" });
    expect(receipt?.detail).toBe("nothing of Dachs's waits on an answer as as_gone: it was answered or its work ended. Send it without answers if it still needs doing");
  });

  it("answers the question card a teammate's turn waits on, saying which bot answered, and settles a sign-in only wait", async () => {
    const w = world({ live: ["req-1"] });
    w.node({ id: "as_live", status: "running" });
    w.store.appendMessage("work", { role: "bot", kind: "options", text: "Soll ich?", card: { title: "Your bot has a question", subtitle: "Soll ich?", options: ["Ja", "Nein"], requestId: "req-1", requestType: "question" } });
    expect(await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Ja", answers: "as_live" })).toMatchObject({ outcome: "injected" });
    expect(w.answeredLive).toEqual([{ threadId: "work", requestId: "req-1", text: "@Fuchs answered: Ja" }]);
    expect(w.rows("work")[0]!.card).toMatchObject({ answered: "answer", answeredText: "Ja", answeredBy: { kind: "bot", name: "Fuchs" } });

    const signIn = world();
    signIn.store.appendMessage("work", { role: "bot", kind: "signin", text: "Sign in", signIn: { url: "https://notion.so", site: "notion.so", place: "browser" } });
    const node = signIn.node({ question: "Waiting on the person: sign in to notion.so", cards: ["m1"] });
    expect(await signIn.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Marco ist angemeldet", answers: node.id })).toMatchObject({ outcome: "injected" });
    expect(signIn.settled).toEqual([node.id]);
  });

  it("does not answer work that waits on a card no bot can settle", async () => {
    const connect = world();
    connect.store.appendMessage("work", { role: "bot", kind: "connector", text: "Connect" });
    const node = connect.node({ question: "Waiting on the person: connect Notion", cards: ["m1"] });
    expect(await connect.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "verbunden", answers: node.id })).toMatchObject({ outcome: "failed" });
    expect(connect.answeredNodes).toEqual([]);
  });
});

describe("a Chief's answer, for the person, to a question a teammate asks them", () => {
  const QUESTION = "Soll ich die alte Version behalten?";
  const asks = (w: ReturnType<typeof world>, threadId: string, question = QUESTION, requestId = "req-p") =>
    w.store.appendMessage(threadId, { role: "bot", kind: "options", text: question, card: { title: "Dachs has a question", subtitle: question, options: ["Ja", "Nein"], requestId, requestType: "question" } });
  const answer = (w: ReturnType<typeof world>, threadId: string) =>
    w.routing.answerForPerson({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, threadId, message: "Ja, behalten" });

  it("reads no thread of the target's for a question no turn is waiting on, so a send does not parse every conversation it has", async () => {
    const idle = world();
    asks(idle, "work");
    asks(idle, "other-work");
    const read = vi.spyOn(idle.store, "messagesFor");
    await idle.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Ja" });
    expect(read).not.toHaveBeenCalled();

    const waiting = world({ live: ["req-p"] });
    asks(waiting, "work");
    const readWaiting = vi.spyOn(waiting.store, "messagesFor");
    await waiting.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Ja" });
    expect(readWaiting).toHaveBeenCalledWith("work");
  });

  it("answers the card in the person's own chat with the teammate, and the card and the Chief's chat say who answered", async () => {
    const w = world({ live: ["req-p"] });
    asks(w, "chat");
    const receipt = await answer(w, "chat");
    expect(receipt).toMatchObject({ botId: "dachs", outcome: "injected", threadId: "chat" });
    expect(receipt?.detail).toBe(`answered its question "${QUESTION}" for the person; it carries on with your answer, and the person can still give their own in that thread`);
    expect(w.answeredLive).toEqual([{ threadId: "chat", requestId: "req-p", text: "@Fuchs answered for the person: Ja, behalten" }]);
    expect(w.rows("chat")[0]!.card).toMatchObject({ answered: "answer", answeredText: "Ja, behalten", answeredBy: { kind: "bot", name: "Fuchs" } });
    expect(w.rows("inbox")).toEqual([expect.objectContaining({ kind: "activity", tool: expect.objectContaining({ name: "Answered Dachs's question for the person" }),
      threadRef: { botId: "dachs", threadId: "chat", title: "Dachs" } })]);
  });

  it("counts against the work once the turn took it, so a later question in the same work still reaches the person", async () => {
    const w = world({ live: ["req-p"] });
    const node = w.node({ id: "as_person", threadId: "chat", status: "running" });
    asks(w, "chat");
    expect(await answer(w, "chat")).toMatchObject({ outcome: "injected" });
    expect(w.recorded).toEqual([{ id: node.id, botId: "fuchs" }]);
  });

  it("counts once the turn took the answer, though updating the card then fails", async () => {
    const w = world({ live: ["req-p"], patchesFail: true });
    const node = w.node({ id: "as_person", threadId: "chat", status: "running" });
    asks(w, "chat");
    await expect(answer(w, "chat")).rejects.toThrow("database is locked");
    expect(w.recorded).toEqual([{ id: node.id, botId: "fuchs" }]);
  });

  it("leaves to the usual thread rules a thread with no live question, one only the person can answer, an archived one and one the Chief opened", async () => {
    const idle = world();
    asks(idle, "chat");
    expect(await answer(idle, "chat"), "the card's turn no longer waits on it").toBeUndefined();
    const theirs = world({ live: ["req-p"] });
    asks(theirs, "chat", "Please sign in to the bank portal");
    expect(await answer(theirs, "chat")).toBeUndefined();
    const w = world({ live: ["req-p"] });
    for (const threadId of ["old-chat", "chief-work", "nowhere"]) {
      asks(w, threadId);
      expect(await answer(w, threadId), threadId).toBeUndefined();
    }
    expect([...idle.answeredLive, ...theirs.answeredLive, ...w.answeredLive]).toEqual([]);
  });

  it("leaves with the person, and does not list, a question in work an outside event started", async () => {
    const w = world({ live: ["req-p"], unattended: ["chat"] });
    asks(w, "chat");
    expect(await answer(w, "chat")).toBeUndefined();
    expect(w.routing.waitingForPerson(FUCHS, [DACHS])).toEqual([]);
    expect(w.answeredLive).toEqual([]);
  });

  it("says nothing was sent when the question was answered meanwhile", async () => {
    const w = world({ live: ["req-p"], takesAnswers: false });
    asks(w, "chat");
    expect(await answer(w, "chat")).toMatchObject({ outcome: "failed", detail: `Dachs's question "${QUESTION}" was answered or closed meanwhile; nothing was sent` });
    expect(w.rows("chat")[0]!.card!.answered).toBeUndefined();
    expect(w.rows("inbox")).toEqual([]);
    expect(w.recorded).toEqual([]);
  });

  it("lists the questions teammates wait on the person for, leaving out threads the Chief opened, archived ones and ones it may not read", () => {
    const w = world({ live: ["req-p"] });
    for (const threadId of ["chat", "old-chat", "chief-work"]) asks(w, threadId);
    const waiting = w.routing.waitingForPerson(FUCHS, [DACHS, OTTER]);
    expect(waiting).toEqual([{ bot: "Dachs", threadId: "chat", thread: "Dachs", question: QUESTION, since: expect.any(Number) }]);
    // Since when: the card's own time, so a Chief can say how long it has waited.
    expect(waiting[0]!.since).toBe(w.rows("chat").find((row) => row.card)!.at);
    expect(w.routing.waitingForPerson(FUCHS, [DACHS], (threadId) => threadId !== "chat")).toEqual([]);
  });
});

describe("a message to the thread where work the sender handed on is running", () => {
  it("goes to that running turn, framed as its requester's, and shows in both conversations; no new work", async () => {
    const w = world();
    const node = w.node({ status: "running" });
    const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Nimm auch die Steuerspalte mit", threadId: "work" });
    expect(receipt).toMatchObject({ botId: "dachs", outcome: "injected", threadId: "work", requestId: node.id });
    expect(w.steered).toHaveLength(1);
    expect(w.steered[0]!.threadId).toBe("work");
    expect(w.steered[0]!.text).toContain(`[From @Fuchs (bot) · addition to assignment ${node.id}, while you work on it · `);
    expect(w.steered[0]!.text).toContain(JSON.stringify("Nimm auch die Steuerspalte mit"));
    expect(w.rows("work")).toEqual([expect.objectContaining({ role: "user", text: "Nimm auch die Steuerspalte mit", peerAsk: { botId: "fuchs", name: "Fuchs" }, aside: true, steered: true })]);
    expect(w.rows("inbox")).toEqual([expect.objectContaining({ kind: "activity", tool: expect.objectContaining({ name: "Sent to Dachs" }), threadRef: { botId: "dachs", threadId: "work", title: "Fix" } })]);
    expect(w.answeredNodes).toEqual([]);
  });

  it.each(["indeterminate" as const, new Error("connection lost")])("keeps an unconfirmed addition on the original work without claiming delivery (%s)", async (steer) => {
    const w = world({ steer });
    const node = w.node({ status: "running" });
    const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Use column B", threadId: "work" });
    expect(receipt).toMatchObject({ outcome: "indeterminate", requestId: node.id, threadId: "work", detail: expect.stringContaining("Do not resend") });
    expect(w.steered).toHaveLength(1);
    expect(w.rows("work")).toEqual([expect.objectContaining({ text: "Use column B", steered: true, steerUnconfirmed: true })]);
    expect(w.rows("inbox")).toEqual([]);
  });

  it.each([DACHS, FUCHS])("does not recreate $name's task deleted before the steer reply arrives", async (owner) => {
    const w = world();
    const node = w.node({ status: "running" });
    const sending = w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Use column B", threadId: "work" });
    expect(w.steered).toHaveLength(1);
    const tasks = w.store.tasks(owner.id);
    const id = owner === DACHS ? "work" : "inbox";
    tasks.splice(tasks.findIndex((task) => task.threadId === id), 1);
    expect(w.store.taskByThread(owner.id, id)).toBeUndefined();
    expect(await sending).toMatchObject({ outcome: "injected", requestId: node.id });
    expect(w.rows("work")).toHaveLength(owner === DACHS ? 0 : 1);
    expect(w.rows("inbox")).toHaveLength(0);
  });

  it.each([
    { steer: "steered", thread: "work", expected: "injected" },
    { steer: "steered", thread: "inbox", expected: "injected" },
    { steer: "indeterminate", thread: "work", expected: "indeterminate" },
  ] as const)("keeps a $steer receipt if the $thread transcript write fails", async ({ steer, thread, expected }) => {
    const w = world({ steer });
    const node = w.node({ status: "running" });
    const append = w.store.appendMessage;
    w.store.appendMessage = (id, row) => {
      if (id === thread) throw new Error("database is locked");
      return append(id, row);
    };
    const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Use column B", threadId: "work" });
    expect(receipt).toMatchObject({ outcome: expected, requestId: node.id });
    expect(w.steered).toHaveLength(1);
  });

  it("is left to become new work when the engine cannot take it now, or the work there is someone else's or handed out this turn", async () => {
    const send = (w: ReturnType<typeof world>, sender: BotRecord, sentThisTurn?: ReadonlySet<string>) =>
      w.routing.relay({ sender, senderThreadId: "inbox", target: DACHS, message: "Nimm auch die Steuerspalte mit", threadId: "work", ...(sentThisTurn ? { sentThisTurn } : {}) });
    const refusing = world({ steer: "refused" });
    refusing.node({ status: "running" });
    expect(await send(refusing, FUCHS)).toBeUndefined();
    expect(refusing.rows("work")).toEqual([]);
    expect(refusing.rows("inbox")).toEqual([]);
    const w = world();
    const node = w.node({ status: "running" });
    expect(await send(w, OTTER)).toBeUndefined();
    expect(await send(w, FUCHS, new Set([node.id]))).toBeUndefined();
    expect(w.steered).toEqual([]);
  });
});

describe("work from outside stays out of a person's work", () => {
  it("neither answers a parked question nor steers into running work in a thread that is not confined", async () => {
    const parked = world({ confined: ["inbox"] });
    parked.node({ question: "Which format?" });
    expect(await parked.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Excel", threadId: "work" })).toBeUndefined();
    expect(parked.answeredNodes).toEqual([]);
    const named = world({ confined: ["inbox"] });
    const asked = named.node({ question: "Which format?" });
    expect(await named.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Excel", answers: asked.id })).toMatchObject({ outcome: "failed" });
    expect(named.answeredNodes).toEqual([]);
    const running = world({ confined: ["inbox"] });
    running.node({ status: "running" });
    expect(await running.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Excel", threadId: "work" })).toBeUndefined();
    expect(running.steered).toEqual([]);
  });

  it("still reaches work of its own lineage", async () => {
    const own = world({ confined: ["inbox", "work"] });
    own.node({ status: "running" });
    expect(await own.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS, message: "Excel", threadId: "work" })).toMatchObject({ outcome: "injected" });
    expect(own.steered).toHaveLength(1);
  });
});

it("amends only work delegated from the exact Chief conversation", async () => {
  const w = world();
  const original = w.node({ status: "running" });
  const input = { sender: FUCHS, senderThreadId: "another-chat", target: DACHS, threadId: original.threadId,
    chiefFollowup: true, selected: true, message: "Use the second source" };
  expect(await w.routing.relay(input)).toMatchObject({ outcome: "failed" });
  expect(w.steered).toHaveLength(0);
  expect(await w.routing.relay({ ...input, senderThreadId: "inbox", sentThisTurn: new Set([original.id]) }))
    .toMatchObject({ outcome: "injected", requestId: original.id, threadId: original.threadId });
  expect(w.steered.map(entry => entry.threadId)).toEqual([original.threadId]);
});

it("queues later Chief updates instead of steering ahead of an already saved update", async () => {
  const w = world();
  const work = w.node({ status: "running", hasPendingAmendments: true });
  const input = { sender: FUCHS, senderThreadId: "inbox", target: DACHS, threadId: work.threadId, chiefFollowup: true, selected: true };
  for (const message of ["Use red", "Actually use green"]) {
    expect(await w.routing.relay({ ...input, message })).toMatchObject({ outcome: "queued", requestId: work.id });
  }
  expect(w.amendments).toEqual(["Use red", "Actually use green"]);
  expect(w.steered).toEqual([]);
});

it("does not blame the engine when a pending Chief update cannot be saved", async () => {
  const w = world({ refuseAmendments: true });
  const work = w.node({ status: "running", hasPendingAmendments: true });
  const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS,
    threadId: work.threadId, chiefFollowup: true, selected: true, message: "Use the updated source" });
  expect(receipt).toMatchObject({ outcome: "failed", detail: expect.stringContaining("No live update was attempted") });
  expect(w.steered).toEqual([]);
});

it("keeps an unconfirmed Chief amendment on its original assignment without a second send", async () => {
  const w = world({ steer: new Error("connection lost") });
  const work = w.node({ status: "running" });
  const receipt = await w.routing.relay({ sender: FUCHS, senderThreadId: "inbox", target: DACHS,
    threadId: work.threadId, chiefFollowup: true, selected: true, message: "Use the updated source" });
  expect(receipt).toMatchObject({ outcome: "indeterminate", requestId: work.id });
  expect(w.steered).toHaveLength(1);
  expect(w.amendments).toEqual([]);
  expect(w.rows("work")).toEqual([expect.objectContaining({ text: "Use the updated source", steerUnconfirmed: true })]);
  expect(w.rows("inbox")).toEqual([]);
});
