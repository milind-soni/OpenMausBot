import { STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "@/lib/activity-runs";
import type { Message } from "@/state/store";
import type { SkillBatchItemStatus } from "../../shared/skill-request";
import { BOT_BUBBLE_FINISH, joinedCorners, plainBotBubble, quietRow, roomTailAnchor, chatTailAnchor, transcriptTailAnchor, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_USER_BUBBLE, simpleRowLayout } from "./chat-bubble";

describe("simple row layout around routine messages", () => {
  it("never tucks an automation row under the bot message or card above it and keeps bubble joins broken", () => {
    const base = new Date(2026, 9, 21, 9, 0).getTime();
    const automation = { routineId: "inbox", runId: "run-1", name: "Inbox brief", trigger: "schedule" as const, executionThreadId: "run-thread", scheduledFor: base };
    const botReply: Message = { id: "b1", parentId: null, role: "bot", kind: "text", text: "Previous reply.", at: base + 1_000 };
    const botCard: Message = { id: "c1", parentId: "b1", role: "bot", kind: "options", at: base + 2_000, card: { title: "Question", subtitle: "Pick one", options: ["A"], requestId: "q1", requestType: "question", answered: "A" } };
    const routineAfterReply: Message = { id: "a1", parentId: "b1", role: "bot", kind: "text", text: "Routine reply.", at: base + 3_000, automation };
    const routineAfterCard: Message = { id: "a2", parentId: "c1", role: "bot", kind: "text", text: "Routine after card.", at: base + 4_000, automation };
    const items = (rows: Message[]): TranscriptItem[] => rows.map((message) => ({ kind: "message", id: message.id, message }));

    const afterReply = simpleRowLayout(items([botReply, routineAfterReply]), { botId: "pepper", showToolCalls: false, unreadIds: null });
    expect(afterReply.tucks).toEqual([false, false]);
    expect(afterReply.joins).toEqual([{ above: false, below: false }, { above: false, below: false }]);

    const afterCard = simpleRowLayout(items([botReply, botCard, routineAfterCard]), { botId: "pepper", showToolCalls: false, unreadIds: null });
    expect(afterCard.tucks).toEqual([false, true, false]);
  });
});

describe("lines that reached the person's inbox", () => {
  it("never join in a team's own layout, so each keeps the room its caption stands in", () => {
    const line = (id: string): TranscriptItem => ({ kind: "message", message: { id, role: "bot", kind: "text", text: id, at: 1, inbox: { kind: "message", from: { name: "Scout" } } } });
    const joins = simpleRowLayout([line("a"), line("b")], { botId: "pepper", showToolCalls: false, unreadIds: null, speaker: () => null }).joins;
    expect(joins).toEqual([{ above: false, below: false }, { above: false, below: false }]);
  });

  it("leave the bubbles around one that says something was shared as they are, in a team's own layout", () => {
    const said = (id: string, inbox?: Message["inbox"]): TranscriptItem => ({ kind: "message", message: { id, role: "bot", kind: "text", text: id, at: 1, inbox } });
    const items = [said("a"), said("b", { kind: "notice", reason: "shared", from: { name: "Cleo" } }), said("c")];
    const inLayout = simpleRowLayout(items, { botId: "pepper", showToolCalls: false, unreadIds: null, speaker: () => null });
    expect(inLayout.joins).toEqual([{ above: false, below: false }, { above: false, below: false }, { above: false, below: false }]);
    expect(inLayout.tucks[1]).toBe(false);
  });
});

describe("a run of one sender's bubbles", () => {
  it("gives each bubble in the run a 6px tail at its bottom corner on its own side, and keeps the top corners round", () => {
    for (const join of [{ above: false, below: true }, { above: true, below: true }, { above: true, below: false }]) {
      expect(joinedCorners("start", join)).toBe("rounded-es-[6px]");
      expect(joinedCorners("end", join)).toBe("rounded-ee-[6px]");
    }
  });

  it("leaves a lone bubble round all over", () => {
    expect(joinedCorners("start", { above: false, below: false })).toBe("");
    expect(joinedCorners("end", { above: false, below: false })).toBe("");
  });
});

describe("a bot's bubble finish", () => {
  it("finishes every bot bubble recipe, in both modes, and never the person's own", () => {
    expect(BOT_BUBBLE_FINISH).toBe("bubble-finish");
    expect(SIMPLE_BOT_BUBBLE.split(" ")).toEqual(expect.arrayContaining(["bg-card", BOT_BUBBLE_FINISH]));
    expect(plainBotBubble(true).split(" ")).toContain(BOT_BUBBLE_FINISH);
    expect(plainBotBubble(false).split(" ")).toEqual(expect.arrayContaining(["bg-card", BOT_BUBBLE_FINISH]));
    expect(SIMPLE_USER_BUBBLE.split(" ")).not.toContain(BOT_BUBBLE_FINISH);
  });

  it("caps Simple bubbles through the --chat-bubble-inset token so phone widths can tighten the end gutter", () => {
    expect(SIMPLE_BUBBLE_MAX).toBe("max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct),calc(100%-var(--chat-bubble-inset,82px)))]");
  });
});

describe("the time under a run's last bubble", () => {
  const base = new Date(2026, 11, 13, 9, 0).getTime();
  const text = (id: string, second: number, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text: `Line ${id}`, at: base + second * 1_000, ...extra });
  const one = (message: Message): TranscriptItem => ({ kind: "message", message });

  it("ends the run above the unread line when the first unread row is a hidden tool step", () => {
    const step: Message = { id: "s1", role: "bot", kind: "activity", text: "Read a file", at: base + 2_000, tool: { name: "read_file" } } as Message;
    const items: TranscriptItem[] = [one(text("b1", 1)), { kind: "run", id: "r1", messages: [step] }, one(text("b2", 3))];
    const layout = simpleRowLayout(items, { botId: "pepper", showToolCalls: false, unreadIds: new Set(["s1", "b2"]) });
    expect(layout.timeBelow[0]).toBe(true);
    expect(layout.joins[0]).toEqual({ above: false, below: false });
    expect(layout.joins[2]).toEqual({ above: false, below: false });
  });

  it("ends the run above a generated picture's card, without a time on the card's own row", () => {
    const media = text("m1", 2, { text: "", media: { status: "done" } as Message["media"] });
    const layout = simpleRowLayout([one(text("b1", 1)), one(media), one(text("b2", 3))], { botId: "pepper", showToolCalls: false, unreadIds: null });
    expect(layout.timeBelow).toEqual([true, false, true]);
  });

  it("keeps a time when the bot changes", () => {
    const items = [
      one(text("b1", 1)), one(text("b2", 2, { from: { botId: "pepper", name: "Pepper", color: "green" } })),
      one(text("b3", 3, { from: { botId: "scout", name: "Scout", color: "blue" } })),
    ];
    const layout = simpleRowLayout(items, { botId: "pepper", showToolCalls: false, unreadIds: null });
    expect(layout.timeBelow).toEqual([false, true, true]);
  });

  it("keeps one time for a run of plain bubbles", () => {
    const layout = simpleRowLayout([one(text("b1", 1)), one(text("b2", 2))], { botId: "pepper", showToolCalls: false, unreadIds: null });
    expect(layout.timeBelow).toEqual([false, true]);
  });
});

describe("a run of bubbles in a chat of several people", () => {
  it("ends where the speaker changes, only when speakers are told apart", () => {
    const line = (id: string, sender: string): TranscriptItem => ({ kind: "message", message: { id, role: "user", kind: "text", text: id, at: 1, sender: { name: sender, id: sender } } });
    const items = [line("a", "dan"), line("b", "dan"), line("c", "ada")];
    const layout = (speaker?: (message: Message) => string | null) => simpleRowLayout(items, { botId: "pepper", showToolCalls: false, unreadIds: null, speaker }).joins;
    expect(layout((message) => message.sender?.name ?? null)).toEqual([{ above: false, below: true }, { above: true, below: false }, { above: false, below: false }]);
    expect(layout()[1]).toEqual({ above: true, below: true });
  });
});

describe("skill-update cards with Show tool calls off", () => {
  const skill = (answered?: string): Message => ({
    id: "s1", role: "bot", kind: "options", at: 1,
    card: { title: "Update weekly-report?", subtitle: "", options: ["Allow", "Deny"], requestId: "r1", tool: "stage_skill", ...(answered ? { answered } : {}),
      skillRequest: { version: 1, requestId: "r1", botId: "b", threadId: "t", stagedId: "st", action: "update", name: "weekly-report", gist: "", warnings: [], createdAt: 1 } },
  });

  const withCard = (more: Partial<NonNullable<Message["card"]>>): Message => {
    const message = skill("allow");
    return { ...message, card: { ...message.card!, ...more } };
  };

  it("keeps a settled one out of the chat, and shows it with tool calls on", () => {
    expect(quietRow(skill("allow"), false)).toBe(true);
    expect(quietRow(skill("allow"), true)).toBe(false);
  });

  it("always shows one still waiting for an answer", () => {
    expect(quietRow(skill(), false)).toBe(false);
  });

  it("keeps the line of one the bot applied on its own: Undo and Share are nowhere else", () => {
    expect(quietRow(withCard({ autoApplied: true }), false)).toBe(false);
  });

  it("keeps one that says what went wrong", () => {
    const batch = (...statuses: SkillBatchItemStatus[]) => withCard({
      skillRequest: undefined,
      skillBatch: {
        version: 1, batchId: "r1", botId: "b", threadId: "t", decisionVersion: 1, createdAt: 1,
        items: statuses.map((status) => ({ ...skill().card!.skillRequest!, status })),
      },
    });
    expect(quietRow(batch("applied", "rejected"), false)).toBe(true);
    expect(quietRow(batch("applied", "failed"), false)).toBe(false);
    expect(quietRow(withCard({ held: "the skill changed since" }), false)).toBe(false);
  });
});

describe("transcript tail anchors", () => {
  const plan: Message = { id: "p", role: "bot", kind: "activity", at: 1, tool: { name: "TodoWrite", ok: true, input: "- [ ] Read" } };
  const empty = { ...plan, id: "empty", tool: { ...plan.tool!, input: "{}" } };
  const stop = { ...plan, id: "stop", tool: { name: STOPPED_TURN_NAME, ok: false } };
  for (const showTools of [true, false]) {
    it(`skips stops drawn inside plans (tools ${showTools})`, () => {
      const anchor = chatTailAnchor([plan, stop], new Set(), showTools);
      expect(anchor(stop)).toBe(false);
      expect(anchor(plan)).toBe(true);
      expect(chatTailAnchor([stop], new Set(), showTools)(stop)).toBe(true);
    });

    it(`uses the latest plan steps and liveness (tools ${showTools})`, () => {
      const anchor = chatTailAnchor([plan, empty], new Set(), showTools);
      expect(anchor(empty)).toBe(false);
      expect(anchor(plan)).toBe(false);
      expect(chatTailAnchor([plan, empty], new Set([empty.id]), showTools)(empty)).toBe(true);
    });
  }

  it("keeps answers and notices above folded or hidden tools", () => {
    const step: Message = { id: "s", role: "bot", kind: "activity", at: 1, tool: { name: "read_file", ok: true } };
    for (const anchor of Object.values(transcriptTailAnchor)) {
      expect(anchor(step)).toBe(false);
      expect(anchor({ ...step, kind: "subagent" })).toBe(false);
      expect(anchor({ ...step, tool: { name: "notice:Paused" } })).toBe(true);
      expect(anchor({ id: "a", role: "bot", kind: "text", at: 1, text: "Done" })).toBe(true);
    }
    const running = { ...step, tool: { name: "read_file" } };
    expect(transcriptTailAnchor.withTools(running)).toBe(true);
    expect(transcriptTailAnchor.withoutTools(running)).toBe(false);
  });

  it("skips internal text but keeps user text and attached files", () => {
    const row: Message = { id: "m", role: "bot", kind: "text", at: 1, text: "<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>" };
    for (const anchor of Object.values(transcriptTailAnchor)) {
      expect(anchor(row)).toBe(false);
      expect(anchor({ ...row, role: "user" })).toBe(true);
      expect(anchor({ ...row, publishedPage: { state: "live", title: "Report", url: "https://example.com" } })).toBe(true);
      expect(anchor({ ...row, attachments: [{ kind: "file", mime: "text/plain", name: "test.txt", path: "/test.txt" }] })).toBe(true);
    }
  });

  it("only counts sign-ins rendered inline", () => {
    const signIn = { url: "https://example.com/login", site: "example.com", place: "browser" as const, reason: "Sign in" };
    const row: Message = { id: "m", role: "bot", kind: "signin", at: 1, signIn, from: { botId: "a", name: "A", color: "blue" } };
    for (const anchor of Object.values(transcriptTailAnchor)) {
      expect(anchor(row)).toBe(false);
      expect(anchor({ ...row, signIn: { ...signIn, done: true } })).toBe(true);
    }
  });

  it("retains a standalone room plan across bots but skips one folded with the next tool", () => {
    const plan: Message = { id: "p", role: "bot", kind: "activity", at: 1, from: { botId: "a", name: "A", color: "blue" }, tool: { name: "TodoWrite", ok: true } };
    const tool = { ...plan, id: "t", tool: { name: "Read", ok: true } };
    const other: Message = { ...tool, from: { botId: "b", name: "B", color: "blue" } };
    const select = (messages: Message[]) => roomTailAnchor(messages, true);
    expect(select([plan, tool])(plan)).toBe(false);
    expect(select([plan, other])(plan)).toBe(true);
  });

  it("keeps chat plan cards and pending room tools but skips folded room plans", () => {
    const row: Message = { id: "m", role: "bot", kind: "activity", at: 1, tool: { name: "TodoWrite" } };
    expect(transcriptTailAnchor.withoutTools(row)).toBe(true);
    expect(transcriptTailAnchor.roomWithoutTools(row)).toBe(false);
    expect(transcriptTailAnchor.roomWithTools(row)).toBe(true);
    const completed = { ...row, tool: { name: "TodoWrite", ok: true } };
    expect(transcriptTailAnchor.withTools(completed)).toBe(true);
    expect(transcriptTailAnchor.roomWithTools(completed)).toBe(false);
  });
});
