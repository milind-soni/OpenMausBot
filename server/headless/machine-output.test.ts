// The bytes a script, a pipe or CI reads: a published contract (docs/headless-cli.md).
import { afterEach, describe, expect, it, vi } from "vitest";

import { jobView, workspaceCalls, WORKSPACE_URL } from "../testing/headless-workspace.ts";
import type { HeadlessIo } from "./output.ts";
import { runHeadless } from "./main.ts";

afterEach(() => { vi.useRealTimers(); });

async function printed(argv: string[], waited: Record<string, unknown> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
  if (waited.status === "timed-out") vi.useFakeTimers({ toFake: ["Date"] });
  const code = await runHeadless(argv, { io, env: { OPENMAUSBOT_URL: WORKSPACE_URL }, ...workspaceCalls(waited) });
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
    expect(await printed(["wait", "--bot", "mochi", "--quiet"], { status: "needs-user", state: "needs-input", job: jobView("needs-input", { needsInput: asks }) })).toMatchInlineSnapshot(`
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
    expect(await printed(["wait", "--bot", "mochi", "--timeout", "1s"], { status: "timed-out", state: "timed-out", job: jobView("running") })).toMatchInlineSnapshot(`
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

  it("wait --since only prints replies from the requested window, preserving the JSON transcript", async () => {
    const previous = { role: "bot", kind: "text", at: 999, text: "Earlier report: [report](older.md)" };
    const stopped = { state: "failed", job: jobView("failed"), messages: [previous] };
    const wait = ["wait", "--bot", "mochi"];
    const resume = [...wait, "--since", "1000"];
    const got = await printed(resume, stopped);
    expect(got.code).toBe(1);
    expect(got.out).not.toMatch(/Earlier report|older\.md/);
    expect(JSON.parse((await printed([...resume, "--json"], stopped)).out).messages).toEqual([previous]);
    expect((await printed(wait, stopped)).out).toContain("Files: older.md");
    expect((await printed(resume, { messages: [{ ...previous, at: 1000 }] })).out).toContain("Files: older.md");
  });

  it("wait keeps an idle conversation's last reply if it is in the requested window", async () => {
    const idle = { state: "idle", job: jobView("idle"), messages: [{ role: "bot", kind: "text", at: 999, text: "[Report](report.md)" }] };
    const wait = ["wait", "--bot", "mochi", "--since"];
    const all = await printed([...wait, "0"], idle);
    expect(all.code).toBe(0);
    expect(all.out).toContain("Files: report.md");
    expect((await printed([...wait, "1000"], idle)).out).not.toContain("report.md");
  });

  it("does not tell a script to keep waiting after stopping on timeout", async () => {
    const got = await printed(["wait", "--bot", "mochi", "--timeout", "1s", "--on-timeout", "stop"],
      { status: "timed-out", state: "timed-out", job: jobView("running") });
    expect(got.code).toBe(4);
    expect(got.out).toContain("Stopped the conversation");
    expect(got.out).not.toMatch(/still running|keeps running|wait again/i);
    expect(got.out).toContain("Thread: t1");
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
      claude · available · default sonnet · 2 models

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
