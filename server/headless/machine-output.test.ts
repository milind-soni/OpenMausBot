// The bytes a script, a pipe or CI reads: a published contract (docs/headless-cli.md).
import { describe, expect, it } from "vitest";

import type { HeadlessIo } from "./output.ts";
import { runHeadless } from "./main.ts";

type Rec = Record<string, any>;

const BOTS: Rec[] = [
  { id: "scout-0123456789", name: "Scout", title: "Research", section: "Growth", activity: "working", busy: true, computer: "cloud", threadId: "t1",
    modelSelection: { instanceId: "claude", model: "sonnet" },
    tasks: [{ threadId: "t1", title: "Pricing pages", busy: true }, { threadId: "t2", title: "", archivedAt: 5 }] },
  { id: "mochi", name: "Mochi", activity: "waiting-on-you", computer: "off", threadId: "t3", tasks: [{ threadId: "t3", title: "Main" }] },
];
const job = (state: string, extra: Rec = {}) => ({ threadId: "t1", state, version: "v1", since: 1_000, now: 1_000, reason: `${state} now`, counts: { running: 1 }, nodes: [], needsInput: [], ...extra });

async function printed(argv: string[], waited: Rec = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
  const callTool = async (name: string, args: Rec, _fetcher: unknown, _signal?: AbortSignal, hooks?: { onProgress?(job: Rec): void }) => {
    if (name === "create_task") return { success: true, task: { taskId: "t1" } };
    if (name === "send_bot_message") return { success: true, botId: "mochi", taskId: "t1", messageId: "m1", at: 5 };
    if (name === "list_bots") return { bots: BOTS };
    if (name === "list_channels") return { channels: [{ id: "launch", name: "Launch", memberIds: ["scout-0123456789", "mochi"], working: false }] };
    if (name === "list_available_models") return { instances: [{ instanceId: "claude", snapshot: { state: "available" }, models: { default: "sonnet" } }] };
    if (name === "get_bot_messages") return { messages: [{ role: "user", kind: "text", text: "Who is\ncheapest?" }, { role: "bot", kind: "activity", tool: { name: "WebFetch", ok: false } }, { role: "bot", kind: "text", text: "**Acme**." }] };
    if (name === "wait_for_conversation") {
      const result = { status: "settled", state: "completed", targetType: "bot", targetId: "mochi", taskId: "t1", hasMore: false, job: job("completed"),
        messages: [{ role: "bot", kind: "text", text: "**Acme** is cheapest: [table](table.md)" }], ...waited };
      hooks?.onProgress?.(result.job);
      if (result.status === "timed-out") await new Promise((resolve) => setTimeout(resolve, args.timeout_seconds * 1_000));
      return result;
    }
    throw new Error(`unexpected tool ${name}`);
  };
  const request = async (path: string) => {
    if (path === "/api/bots?messages=0") return { bots: BOTS, groups: [] };
    if (path === "/api/paused") return { heldBots: [] };
    if (path === "/.well-known/openmausbot/environment") return { label: "Studio", version: "0.1.217" };
    if (path === "/api/auth/session") return { kind: "loopback", scopes: ["admin", "client"] };
    if (path.startsWith("/api/threads/t1/job")) return job("idle");
    throw new Error(`unexpected path ${path}`);
  };
  const code = await runHeadless(argv, { io, env: { OPENMAUSBOT_URL: "http://127.0.0.1:19999" }, callTool: callTool as any, request: request as any });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("what a script reads", () => {
  it("run: the reply on stdout, one JSON object a line on stderr", async () => {
    expect(await printed(["run", "Mochi", "Compare the prices", "--send-id", "retry-key-12345678"])).toMatchInlineSnapshot(`
      {
        "code": 0,
        "err": "{"event":"started","threadId":"t1","target":{"type":"bot","id":"mochi","name":"Mochi"},"sendId":"retry-key-12345678","messageId":"m1","since":5}
      {"event":"job","threadId":"t1","state":"completed","reason":"completed now","counts":{"running":1}}",
        "out": "Done: completed now

      **Acme** is cheapest: [table](table.md)

      Files: table.md
      Thread: t1",
      }
    `);
  });

  it("run that needs an answer, and one that ran out of time", async () => {
    const asks = [{ id: "n", botId: "mochi", botName: "Mochi", threadId: "t1", question: "Which\nregion?" }];
    expect(await printed(["wait", "--bot", "mochi", "--quiet"], { status: "needs-user", state: "needs-input", job: job("needs-input", { needsInput: asks }) })).toMatchInlineSnapshot(`
      {
        "code": 3,
        "err": "",
        "out": "Needs you: needs-input now

      **Acme** is cheapest: [table](table.md)

      Files: table.md
      Mochi asks: Which region?
      Thread: t1 (wait again: openmausbot wait --thread t1 --since 1000)",
      }
    `);
    expect(await printed(["wait", "--bot", "mochi", "--timeout", "1s"], { status: "timed-out", state: "timed-out", job: job("running") })).toMatchInlineSnapshot(`
      {
        "code": 4,
        "err": "{"event":"job","threadId":"t1","state":"running","reason":"running now","counts":{"running":1}}",
        "out": "Still running: running now (it keeps running)

      **Acme** is cheapest: [table](table.md)

      Files: table.md
      Thread: t1 (wait again: openmausbot wait --thread t1 --since 1000)",
      }
    `);
  });

  it("the lists", async () => {
    const lists = [["status"], ["bots"], ["channels"], ["models"], ["messages", "--bot", "mochi"], ["threads", "list", "Scout"], ["bots", "get", "Scout"]];
    const said = await Promise.all(lists.map(async (verb) => `$ ${verb.join(" ")}\n${(await printed(verb)).out}`));
    expect(said.join("\n\n")).toMatchInlineSnapshot(`
      "$ status
      Studio · MausBot 0.1.217 · http://127.0.0.1:19999 · not signed in

      BOT    STATE           COMPUTER  TEAM    ID
      Scout  working         cloud     Growth  scout-01…
      Mochi  waiting on you  none      —       mochi

      2 bots: 1 working · 1 waiting on you

      $ bots
      Scout — Research · team Growth · working · id scout-0123456789
      Mochi · no team · waiting on you · id mochi

      $ channels
      Launch · 2 members · idle · id launch

      $ models
      claude · available · default sonnet

      $ messages --bot mochi
      you: Who is cheapest?
      bot: [WebFetch, failed]
      bot: **Acme**.

      $ threads list Scout
      THREAD  TITLE            STATE
      t1      * Pricing pages  working
      t2      Untitled         archived

      $ bots get Scout
      Scout — Research
        id          scout-0123456789
        team        Growth
        state       working
        computer    cloud
        model       claude/sonnet
        approvals   ask
        threads     2 (1 working)"
    `);
  });

  it("an error, plain and as JSON", async () => {
    expect(await printed(["bots", "get", "Nobody"])).toMatchInlineSnapshot(`
      {
        "code": 7,
        "err": "error: no bot named "Nobody"
      hint: openmausbot status lists them",
        "out": "",
      }
    `);
    expect(await printed(["bots", "get", "Nobody", "--json"])).toMatchInlineSnapshot(`
      {
        "code": 7,
        "err": "",
        "out": "{
        "ok": false,
        "error": "no bot named \\"Nobody\\"",
        "hint": "openmausbot status lists them",
        "exitCode": 7
      }",
      }
    `);
  });
});
