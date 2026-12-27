import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "./store.ts";

let home: string;
let mdb: typeof import("./message-db.ts");
let roomThreadSummaries: typeof import("./message-db-thread-summaries.ts").roomThreadSummaries;
let at = 1_000;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "omb-thread-summaries-"));
  vi.resetModules();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("OMB_DATA_DIR", join(home, "data"));
  mdb = await import("./message-db.ts");
  ({ roomThreadSummaries } = await import("./message-db-thread-summaries.ts"));
});

afterEach(() => {
  mdb.closeMessageDb();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

let next = 0;
function add(threadId: string, message: Partial<Message> & Pick<Message, "role" | "kind">): Message {
  at += 1_000;
  const full = { id: `m${++next}`, at, ...message } as Message;
  mdb.appendMessage(threadId, full);
  return full;
}
const person = (text: string, extra: Partial<Message> = {}) => ({ role: "user" as const, kind: "text" as const, text, ...extra });
const answer = (botId: string, text: string, extra: Partial<Message> = {}) =>
  ({ role: "bot" as const, kind: "text" as const, text, from: { botId, name: botId, color: "blue" }, turnId: `t${next}`, turnTerminal: true, ...extra });

describe("room thread summaries", () => {
  it("reads each thread's first line, its reply count, its last reply and who replied", () => {
    const first = add("a", person("Plan the launch", { sender: { id: "ana@example.com", name: "Ana" } }));
    add("a", answer("kiwi", "On it"));
    add("a", { role: "bot", kind: "text", text: "thinking out loud", from: { botId: "kiwi", name: "Kiwi", color: "blue" }, turnId: "t-mid" });
    add("a", { role: "bot", kind: "activity", tool: { name: "Bash", ok: true } } as Partial<Message> & Pick<Message, "role" | "kind">);
    add("a", person("asked for Ana", { peerAsk: { botId: "kiwi", name: "Kiwi" } }));
    add("a", person("[peer context]", { aside: true }));
    add("a", answer("pip", "Here is the plan"));
    const thanks = add("a", person("Thanks", { sender: { id: "ana@example.com", name: "Ana" } }));
    const last = add("a", answer("kiwi", "Done"));

    const [summary] = roomThreadSummaries(["a"]);
    expect(summary).toEqual({
      threadId: "a",
      first: { text: "Plan the launch", speaker: { person: { id: "ana@example.com", name: "Ana" } }, at: first.at },
      replies: 4,
      lastReplyAt: last.at,
      repliers: [{ botId: "kiwi" }, { person: { id: "ana@example.com", name: "Ana" } }, { botId: "pip" }],
      latest: [
        { text: "Thanks", speaker: { person: { id: "ana@example.com", name: "Ana" } }, at: thanks.at },
        { text: "Done", speaker: { botId: "kiwi" }, at: last.at },
      ],
    });
  });

  it("keeps the threads in the order asked, with an empty one and a bot-first one", () => {
    add("b", answer("kiwi", "Good morning, here is the brief"));
    const summaries = roomThreadSummaries(["empty", "b"]);
    expect(summaries.map((row) => row.threadId)).toEqual(["empty", "b"]);
    expect(summaries[0]).toEqual({ threadId: "empty", first: null, replies: 0, lastReplyAt: null, repliers: [] });
    expect(summaries[1]).toMatchObject({ first: { text: "Good morning, here is the brief", speaker: { botId: "kiwi" } }, replies: 0, lastReplyAt: null, repliers: [] });
  });

  it("clips a long first line and names the person with no sender by nothing", () => {
    add("c", person("x".repeat(900)));
    const [summary] = roomThreadSummaries(["c"]);
    expect(summary.first?.text).toHaveLength(400);
    expect(summary.first?.clipped).toBe(true);
    expect(summary.first?.speaker).toEqual({ person: {} });
  });

  it("caps repliers at five, newest first", () => {
    add("d", person("Who is here?"));
    for (const bot of ["b1", "b2", "b3", "b4", "b5", "b6"]) add("d", answer(bot, `I am ${bot}`));
    const [summary] = roomThreadSummaries(["d"]);
    expect(summary.replies).toBe(6);
    expect(summary.repliers).toEqual(["b6", "b5", "b4", "b3", "b2"].map((botId) => ({ botId })));
  });

  it("lists a thread whose only lines a webhook or a bot's post put there, and counts a later post as a reply", () => {
    const hook = add("f", { role: "bot", kind: "text", text: "Deploy finished", from: { botId: "kiwi", name: "Kiwi", color: "blue" }, webhookPost: true });
    const post = add("f", { role: "bot", kind: "text", text: "Posted the notes", from: { botId: "pip", name: "Pip", color: "blue" }, peerPost: {} });
    const [summary] = roomThreadSummaries(["f"]);
    expect(summary).toEqual({ threadId: "f", first: { text: "Deploy finished", speaker: { botId: "kiwi" }, at: hook.at }, replies: 1, lastReplyAt: post.at, repliers: [{ botId: "pip" }],
      latest: [{ text: "Posted the notes", speaker: { botId: "pip" }, at: post.at }] });
  });

  it("counts a person's own follow-up as a reply but not their first line", () => {
    add("e", person("one"));
    add("e", person("two"));
    const [summary] = roomThreadSummaries(["e"]);
    expect(summary.replies).toBe(1);
    expect(summary.repliers).toEqual([{ person: {} }]);
  });

  it("counts only the branch a thread shows: an edited line and a retried answer leave no extra replies", () => {
    const first = add("g", person("Plan the launch", { parentId: null }));
    const asked = add("g", person("Which day?", { parentId: first.id }));
    const old = add("g", answer("kiwi", "Friday", { parentId: asked.id }));
    // Editing "Which day?" sends the new words beside it, and the bot answers again on the new branch.
    const edited = add("g", person("Which day, and who?", { parentId: first.id }));
    const fresh = add("g", answer("pip", "Friday, with Ana", { parentId: edited.id }));
    // A lone thread beside it keeps its plain count in the same read.
    add("h", person("Plain", { parentId: null }));
    const plainReply = add("h", answer("kiwi", "Yes", { parentId: "m-none" }));

    const [g, h] = roomThreadSummaries(["g", "h"]);
    expect(g).toMatchObject({ first: { text: "Plan the launch" }, replies: 2, lastReplyAt: fresh.at, repliers: [{ botId: "pip" }, { person: {} }] });
    expect(g.latest?.map((line) => line.text), "the latest lines come from the shown branch").toEqual(["Which day, and who?", "Friday, with Ana"]);
    expect(h).toMatchObject({ replies: 1, lastReplyAt: plainReply.at });

    mdb.setActiveLeaf("g", old.id);
    const [back] = roomThreadSummaries(["g"]);
    expect(back, "switching back shows the older branch's lines").toMatchObject({ replies: 2, lastReplyAt: old.at, repliers: [{ botId: "kiwi" }, { person: {} }] });
    expect(back.latest?.map((line) => line.text)).toEqual(["Which day?", "Friday"]);
  });

  it("reads an edited first line as the thread's first line", () => {
    add("i", person("Draft", { parentId: null }));
    const edited = add("i", person("Final words", { parentId: null }));
    add("i", answer("kiwi", "Got it", { parentId: edited.id }));
    const [summary] = roomThreadSummaries(["i"]);
    expect(summary).toMatchObject({ first: { text: "Final words", at: edited.at }, replies: 1, repliers: [{ botId: "kiwi" }] });
    expect(summary.latest?.map((line) => line.text), "the line it replaced is no reply").toEqual(["Got it"]);
  });

  it("shows the last two replies, never the first line, and none while nobody replied", () => {
    add("j", person("Only me"));
    add("k", person("Start"));
    add("k", answer("kiwi", "One reply"));
    add("l", person("Start"));
    for (const text of ["r1", "r2", "r3"]) add("l", answer("kiwi", text));
    const [j, k, l] = roomThreadSummaries(["j", "k", "l"]);
    expect(j).not.toHaveProperty("latest");
    expect(k.latest?.map((line) => line.text)).toEqual(["One reply"]);
    expect(l.latest?.map((line) => line.text)).toEqual(["r2", "r3"]);
  });

  it("clips a long reply to its own limit", () => {
    add("m", person("Start"));
    add("m", answer("kiwi", "y".repeat(900)));
    add("m", answer("pip", "short"));
    const [summary] = roomThreadSummaries(["m"]);
    expect(summary.latest?.[0]?.text).toHaveLength(200);
    expect(summary.latest?.[0]?.clipped).toBe(true);
    expect(summary.latest?.[1]).toEqual({ text: "short", speaker: { botId: "pip" }, at: expect.any(Number) });
  });

  it("keeps an emoji at the reply limit whole and clips by characters", () => {
    add("n", person("Start"));
    add("n", answer("kiwi", `${"x".repeat(199)}\u{1F600}`));
    add("n", answer("pip", `${"x".repeat(200)}\u{1F600}`));
    const [summary] = roomThreadSummaries(["n"]);
    expect(summary.latest?.[0]).toEqual({ text: `${"x".repeat(199)}\u{1F600}`, speaker: { botId: "kiwi" }, at: expect.any(Number) });
    expect(summary.latest?.[1]).toMatchObject({ text: "x".repeat(200), clipped: true });
  });

  it("leaves out what the server wrote in a person's place when only what was said is asked for", () => {
    add("p", person("Work on this board item now. Give a clear result", { sender: { name: "Handoff" } }));
    const done = add("p", answer("kiwi", "z".repeat(900), { attachments: [{ kind: "file", path: "/a", mime: "text/csv", name: "a.csv" }] }));
    add("q", person("Every Friday: post the numbers", { origin: "routine" } as Partial<Message>));
    add("r", person("From a customer", { sender: { name: "Ivy" }, via: "api" }));
    add("r", person("Mine", { sender: { id: "ada", name: "Ada" } }));
    const [p, q, r] = roomThreadSummaries(["p", "q", "r"], true);
    expect(p).toMatchObject({ first: { speaker: { botId: "kiwi" }, at: done.at, attached: true }, replies: 0 });
    expect(q.first).toBeNull();
    expect(r).toMatchObject({ first: { text: "From a customer" }, replies: 1 });
    expect(roomThreadSummaries(["p"])[0], "other modes count as before").toMatchObject({ first: { speaker: { person: { name: "Handoff" } } }, replies: 1 });
  });

  it("carries a long answer to the longer limit, and what stands in place of one", () => {
    add("s", person("Start"));
    add("s", answer("kiwi", "w".repeat(1_200)));
    add("t", person("Start"));
    const refused = add("t", { role: "bot", kind: "activity", from: { botId: "kiwi", name: "Kiwi", color: "blue" }, tool: { name: "The limit is reached", ok: false } });
    add("u", person("Start"));
    add("u", { role: "bot", kind: "activity", tool: { name: "Bash", ok: false, itemId: "call-1" } });
    const [s, t, u] = roomThreadSummaries(["s", "t", "u"], true);
    expect(s.latest?.[0]).toMatchObject({ clipped: true, text: "w".repeat(1_000) });
    expect(t).toMatchObject({ replies: 0, excuse: { speaker: { botId: "kiwi" }, at: refused.at, tool: { name: "The limit is reached" } } });
    expect(u, "a step that failed is no answer").not.toHaveProperty("excuse");
  });
});
