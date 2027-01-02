import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobView, person, workspaceCalls, WORKSPACE_BOTS, WORKSPACE_URL } from "../testing/headless-workspace.ts";
import { runHeadless } from "./main.ts";

type Rec = Record<string, any>;

const NOW = Date.parse("2026-12-25T12:00:00Z");
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

async function seen(argv: string[], { columns = 80, waited = {}, calls = workspaceCalls(waited) }: { columns?: number; waited?: Rec; calls?: ReturnType<typeof workspaceCalls> } = {}) {
  const { screen, io } = person(columns, 60);
  const code = await runHeadless(argv, { io, env: { OPENMAUSBOT_URL: WORKSPACE_URL }, ...calls });
  return { code, text: screen.text(), screen };
}

describe("what a person sees", () => {
  it("the lists", async () => {
    const lists = [["status"], ["bots"], ["channels"], ["models"], ["messages", "--bot", "mochi"], ["threads", "list", "Scout"], ["bots", "get", "Scout"]];
    const said = await Promise.all(lists.map(async (verb) => `$ ${verb.join(" ")}\n${(await seen(verb)).text}`));
    expect(said.join("\n\n")).toMatchInlineSnapshot(`
      "$ status
       Studio  127.0.0.1:19999

       ▐••▌ Mochi  waiting on you

       Growth
       ▐••▌ Scout  working         Pricing pages

      $ bots
       ▐••▌ Mochi                    waiting on you

       Growth
       ▐••▌ Scout  Research  sonnet  working

      $ channels
       ▐••▌▐••▌  Launch  Scout, Mochi

      $ models
       Claude
       claude/sonnet  Sonnet 5.6  default
       claude/haiku   Haiku 5.5

      $ messages --bot mochi
       › Who is
         cheapest?

            ▸ 1 step

       ▐••▌ Acme.

      $ threads list Scout
       ›  Pricing pages  working   t1
          Untitled       archived  t2

      $ bots get Scout
       ▐••▌ Scout  Research

       Now        working
       Team       Growth
       Model      claude/sonnet
       Approvals  ask
       Computer   cloud
       Id         scout-0123456789

       Conversations
       Pricing pages  working
       Untitled       archived"
    `);
  });

  it("a job's answer, and one that asks back", async () => {
    expect((await seen(["wait", "--bot", "mochi"])).text).toMatchInlineSnapshot(`
      " ▐••▌ Acme is cheapest: table (table.md)

         ▣ table.md

       ✓ Done in 0s
         Reply with openmausbot run --thread t1 "…""
    `);
    const asks = [{ id: "n", botId: "mochi", botName: "Mochi", threadId: "t1", question: "Which\nregion?" }];
    expect((await seen(["wait", "--bot", "mochi"], { waited: { status: "needs-user", state: "needs-input", job: jobView("needs-input", { needsInput: asks }) } })).text).toMatchInlineSnapshot(`
      " ▐••▌ Acme is cheapest: table (table.md)

         ▣ table.md

       ! Mochi asks: Which region?
         Answer it in MausBot, then openmausbot wait --thread t1 --since 1000"
    `);
  });

  it("does not invite an answer to a job stopped on input", async () => {
    const needsInput = [{ botName: "Mochi", question: "Which region?" }];
    const got = await seen(["run", "Mochi", "Compare", "--on-input", "stop"], {
      waited: { status: "needs-user", state: "needs-input", job: jobView("needs-input", { needsInput }) },
    });
    expect(got.code).toBe(3);
    expect(got.text).toContain("Stopped the conversation");
    expect(got.text).toContain("Thread: t1");
    expect(got.text).not.toMatch(/Answer it|openmausbot wait/);
  });

  it("keeps the thread ID when a timeout stops a job before a reply", async () => {
    const got = await seen(["wait", "--bot", "mochi", "--timeout", "1s", "--on-timeout", "stop"], {
      waited: { status: "timed-out", state: "timed-out", job: jobView("running"), messages: [] },
    });
    expect(got.code).toBe(4);
    expect(got.text).toContain("Stopped the conversation after the timeout.");
    expect(got.text).toContain("Thread: t1");
    expect(got.text).not.toMatch(/keeps running|openmausbot wait/);
  });

  it("the engines that can be used, and what keeps the others", async () => {
    const engines = [
      { instanceId: "claude", displayName: "Claude", snapshot: { state: "available" }, models: { default: "m1", options: Array.from({ length: 12 }, (_, at) => ({ id: `m${at + 1}`, label: `Model ${at + 1}` })) } },
      { instanceId: "openai", displayName: "OpenAI", access: "api", snapshot: { state: "available", authenticated: false }, models: { default: "gpt-5", options: [{ id: "gpt-5" }, { id: "gpt-4", label: "GPT-4", older: true }] } },
      { instanceId: "codex", displayName: "Codex", access: "subscription", snapshot: { state: "available", authenticated: false } },
      { instanceId: "groq", displayName: "Groq", snapshot: { state: "unavailable" } },
    ];
    const calls = { ...workspaceCalls(), callTool: (async () => ({ instances: engines })) as any };
    const all = (await seen(["models"], { calls })).text.split("\n");
    expect(all.slice(0, 3)).toEqual([" Claude", " claude/m1   Model 1   default", " claude/m2   Model 2"]);
    expect(all.slice(-5)).toEqual([" 2 more: openmausbot models claude", "", " Key refused: OpenAI", " Not signed in: Codex", " Not set up: Groq"]);
    expect((await seen(["models", "claude"], { calls })).text.split("\n")).toHaveLength(13);
    expect((await seen(["models", "openai"], { calls })).text).toBe(" OpenAI  Key refused\n openai/gpt-5         default\n openai/gpt-4  GPT-4");
  });

  it("a model's id whole, where the window has no room for its name", async () => {
    const id = "claude-sonnet-5-5[1m]";
    const engine = { instanceId: "claude", displayName: "Claude", snapshot: { state: "available" }, models: { default: id, options: [{ id, label: "Claude Sonnet 5.5 (1M)" }] } };
    const calls = { ...workspaceCalls(), callTool: (async () => ({ instances: [engine] })) as any };
    expect((await seen(["models", "claude"], { columns: 52, calls })).text).toBe(` Claude\n claude/${id}  Claude Sonn…  default`);
  });

  it("an error, with a guess when one is close", async () => {
    expect((await seen(["bots", "get", "Scuot"])).text).toMatchInlineSnapshot(`
      " ✗ No bot named "Scuot"
         Did you mean Scout? openmausbot status lists them"
    `);
    expect((await seen(["run", "Scout", "hi", "--waitt", "job"])).text).toMatchInlineSnapshot(`
      " ✗ run has no option --waitt
         Did you mean --wait? Run openmausbot help run, or put -- before text that
         starts with a dash"
    `);
  });

  it("that a team is new, and which one it looks like", async () => {
    expect((await seen(["new-bot", "Rio", "--team", "Growht"])).text).toBe(' ✓ Made Rio in Growht\n   Growht is a new team. Did you mean Growth?\n   Give it work with openmausbot run "Rio" "…"');
    expect((await seen(["new-bot", "Rio", "--team", "Growth"])).text).toBe(' ✓ Made Rio in Growth\n   Give it work with openmausbot run "Rio" "…"');
  });

  it("nothing that is wider than the window", async () => {
    for (const columns of [34, 60, 200]) {
      for (const argv of [["status"], ["bots"], ["channels"], ["messages", "--bot", "mochi"], ["threads", "list", "Scout"], ["help"], ["help", "run"], ["help", "bots"]]) {
        const { screen } = await seen(argv, { columns });
        expect(screen.wrapped, `${argv.join(" ")} at ${columns}`).toBe(0);
      }
    }
  });

  it("no escape codes and no secrets from what others wrote", async () => {
    const calls = workspaceCalls();
    const bots = [{ ...WORKSPACE_BOTS[0], name: "Sc\u001b[2Jout\u202e", tasks: [{ threadId: "t1", title: "key sk-ant-abcdefghijklmnopqrstuv0123", busy: true }] }];
    const request = async (path: string) => (path === "/api/bots?messages=0" ? { bots, groups: [] } : calls.request(path));
    const { text } = await seen(["status"], { calls: { ...calls, request: request as any } });
    expect(text).toContain("Studio");
    expect(text).not.toContain("sk-ant-abcdefghijklmnopqrstuv0123");
    expect(text).not.toContain("\u202e");
  });
});
