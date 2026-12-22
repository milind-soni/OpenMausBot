import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { harnessMcpTokenEnv } from "../harness-mcp-token.ts";
import { scanScript } from "../routine-script.ts";
import { runScript } from "../routine-script-runner.ts";
import type { Routine } from "../routines.ts";
import { createRoutineScriptTools, scriptThreadId, type ScriptRunTurn } from "./routine-script-tools.ts";

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Seen = { path: string; authorization?: string; body: Record<string, unknown> };

/** The server's internal routes as a script's calls meet them: each answer by path. */
async function internalRoutes(answer: (seen: Seen) => unknown): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const one = { path: req.url ?? "", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), body: raw ? JSON.parse(raw) : {} };
      seen.push(one);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(one)));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, seen };
}

const routine = { id: "r1", botId: "bot-1" } as Routine;

function host(port: number, over: { browserToken?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-au-tools-"));
  dirs.push(dir);
  const opened: Array<{ botId: string; threadId: string }> = [];
  const closed: ScriptRunTurn[] = [];
  const minted: Array<{ turn: unknown; kind: string }> = [];
  const tools = createRoutineScriptTools({
    port: () => port,
    open: (botId, threadId) => { opened.push({ botId, threadId }); return `gen-${opened.length}`; },
    close: (turn) => { closed.push(turn); },
    mint: (turn, kind) => { minted.push({ turn: { botId: turn.botId, threadId: turn.threadId, generation: turn.generation }, kind }); return `${kind}-token`; },
    browser: async () => (over.browserToken === null ? null : { env: { [harnessMcpTokenEnv("browser")]: over.browserToken ?? "browser-token" } }),
    folder: () => dir,
    fetch: async ({ url }) => ({ status: 201, headers: { "x-ci": "green" }, body: JSON.stringify({ url }) }),
  });
  const run = (code: string) => {
    const scan = scanScript(code);
    if (!scan.ok) throw new Error(scan.error);
    return runScript({ code, uses: scan.uses, state: null, now: 0, runs: 0, tools: tools(routine) });
  };
  return { opened, closed, minted, run, dir, tools };
}

describe("a routine script's tools", () => {
  it("opens no turn for a script that calls no tool", async () => {
    const { port } = await internalRoutes(() => ({}));
    const h = host(port);
    expect(await h.run("return { state: 1 };")).toEqual({ ok: true, state: 1 });
    expect(h.opened).toEqual([]);
    expect(h.closed).toEqual([]);
  });

  it("calls a connected app through the connectors gate with a capability of the script run's own turn, then ends it", async () => {
    const { port, seen } = await internalRoutes(() => ({ jsonrpc: "2.0", result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { workflow_runs: [{ id: 7, conclusion: "failure" }] } }) }] } }));
    const h = host(port);
    const outcome = await h.run("const r = await tools.app('github', 'GITHUB_LIST_WORKFLOW_RUNS', { repo: 'web' }); return { state: r };");
    expect(outcome).toMatchObject({ ok: true, state: { workflow_runs: [{ id: 7, conclusion: "failure" }] } });
    expect(h.opened).toEqual([{ botId: "bot-1", threadId: scriptThreadId("r1") }]);
    expect(h.minted).toEqual([{ turn: { botId: "bot-1", threadId: "routine-script-r1", generation: "gen-1" }, kind: "connectors" }]);
    expect(seen).toEqual([{ path: "/api/internal/connectors/mcp", authorization: "Bearer connectors-token", body: expect.objectContaining({ method: "tools/call" }) }]);
    expect(h.closed).toEqual([{ botId: "bot-1", threadId: "routine-script-r1", generation: "gen-1" }]);
  });

  it("throws the gate's refusal into the program", async () => {
    const { port } = await internalRoutes(() => ({ jsonrpc: "2.0", result: { isError: true, content: [{ type: "text", text: "This bot may not use GitHub." }] } }));
    const h = host(port);
    expect(await h.run("await tools.app('github', 'GITHUB_DELETE_REPO', {});")).toMatchObject({ ok: false, error: expect.stringContaining("may not use GitHub") });
    expect(h.closed).toHaveLength(1);
  });

  it("drives the browser through its route with the bot's browser capability, on the engine it runs", async () => {
    const { port, seen } = await internalRoutes(({ body }) => body.method === "tools/list"
      ? { result: { tools: [{ name: "agent_browser_open" }, { name: "agent_browser_read" }] } }
      : { result: { content: [{ type: "text", text: (body.params as { name: string }).name === "agent_browser_read" ? "t1: \"CI\" at https://ci\nAll checks passed" : "opened" }] } });
    const h = host(port);
    expect(await h.run("await tools.browser.open('https://ci.example.com'); return { state: await tools.browser.text('main') };")).toEqual({ ok: true, state: "All checks passed" });
    expect(seen.map((one) => [one.path, one.authorization, one.body.method, (one.body.params as { name?: string } | undefined)?.name])).toEqual([
      ["/api/internal/browser/mcp", "Bearer browser-token", "tools/list", undefined],
      ["/api/internal/browser/mcp", "Bearer browser-token", "tools/call", "agent_browser_open"],
      ["/api/internal/browser/mcp", "Bearer browser-token", "tools/call", "agent_browser_read"],
    ]);
  });

  it("starts no page step once the run has ended, even within one browser function", async () => {
    const stop = new AbortController();
    const { port, seen } = await internalRoutes(({ body }) => {
      if (body.method === "tools/list") return { result: { tools: [{ name: "agent_browser_fill" }, { name: "agent_browser_get_text" }] } };
      stop.abort();
      return { result: { content: [{ type: "text", text: "done" }] } };
    });
    const tools = createRoutineScriptTools({ port: () => port, open: () => "gen-1", close: () => {}, mint: () => "t", browser: async () => ({ env: { [harnessMcpTokenEnv("browser")]: "browser-token" } }), folder: () => "." })(routine);
    await expect(tools.browser("fill", ["#name", "Ada", { submit: true }], stop.signal)).rejects.toThrow();
    expect(seen.map((one) => (one.body.params as { name?: string } | undefined)?.name ?? one.body.method), "Enter is never pressed after the stop").toEqual(["tools/list", "agent_browser_fill"]);
    await expect(tools.browser("text", [], stop.signal)).rejects.toThrow("The script's run has ended.");
    expect(seen).toHaveLength(2);
  });

  it("says when the bot has no browser", async () => {
    const { port } = await internalRoutes(() => ({}));
    const h = host(port, { browserToken: null });
    expect(await h.run("await tools.browser.open('https://x');")).toMatchObject({ ok: false, error: expect.stringContaining("browser isn't available") });
  });

  it("runs a command as the bot in its folder, and refuses the cloud computer", async () => {
    const { port } = await internalRoutes(() => ({}));
    const h = host(port);
    const shell = process.platform === "win32" ? "echo hi" : "printf hi; pwd";
    expect(await h.run(`const r = await tools.shell(${JSON.stringify(shell)}); return { state: r.output };`)).toMatchObject({ ok: true, state: expect.stringContaining("hi") });
    expect(await h.run("await tools.shell('ls', { where: 'vm' });")).toMatchObject({ ok: false, error: expect.stringContaining("box only") });
    expect(h.opened).toEqual([]);
  });

  it("reports a shell timeout only when the command's own deadline fired first", async () => {
    const { shell } = host(0).tools(routine);
    const timer = vi.spyOn(AbortSignal, "timeout");
    try {
      for (const first of ["shell", "run"]) {
        const run = new AbortController(), deadline = new AbortController();
        timer.mockReturnValueOnce(deadline.signal);
        const pending = shell({ command: "echo partial", signal: run.signal });
        expect(timer).toHaveBeenLastCalledWith(25_000);
        const order = first === "shell" ? [deadline, run] : [run, deadline];
        for (const controller of order) controller.abort();
        const result = await pending;
        if (first === "run") expect(result.output).not.toContain("timed out");
        else expect(result).toEqual({ ok: false, output: "tools.shell timed out after 25000 ms" });
      }
    } finally {
      timer.mockRestore();
    }
  });

  it("fetches with status, headers and body", async () => {
    const { port } = await internalRoutes(() => ({}));
    const h = host(port);
    expect(await h.run("const r = await fetch('https://api.example.com/status'); return { state: { status: r.status, ci: r.headers['x-ci'], body: await r.json() } };"))
      .toEqual({ ok: true, state: { status: 201, ci: "green", body: { url: "https://api.example.com/status" } } });
  });
});
