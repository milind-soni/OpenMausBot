import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrowserLive } from "../browser-live.ts";
import { attachesToChrome, type BrowserRuntime } from "../browser-runtime.ts";
import type { ListenerOwnership } from "./egress/ownership.ts";
import type { EgressHost } from "./egress/policy.ts";
import { REDDIT_REFUSAL } from "./egress/reddit.ts";
import { BrowserEgress, OwnListeners } from "./egress/registry.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ProcessRegistry } from "./chrome/processes.ts";
import { browserRoot } from "./chrome/profile.ts";
import { createBrowserInputLog } from "./input-log.ts";
import type { Backend } from "./backends.ts";
import { PaneBackend } from "./pane/backend.ts";
import { PaneLink } from "./pane/link.ts";
import { SCRIPT_TOOL } from "./script-tool.ts";
import { backendFor, CHROME_ENGINE, ChromeEngine, chromeTarget, LiveRouter, profileKey, RuntimeRouter, type RuntimeRouterOptions } from "./engines.ts";

const AGENT_BROWSER = { command: "/opt/agent-browser", args: ["--session", "s"], env: { AGENT_BROWSER_SESSION: "s" } };
const CHROME = { command: CHROME_ENGINE, args: ["bot:a"], env: {} };

function engines(options: RuntimeRouterOptions = {}) {
  const old = {
    agentRpc: vi.fn(async (_session: string, _spec: unknown, _method: string, _params: unknown, beforeDispatch?: () => void) => { beforeDispatch?.(); return "agent-browser"; }),
    previewFrame: vi.fn(async (_session: string, capture: () => Promise<unknown>) => capture()),
    withSecretInput: vi.fn(async (_session: string, _spec: unknown, fn: () => Promise<unknown>) => fn()),
    heldBy: vi.fn(() => "person"),
    interrupted: vi.fn(() => false),
    interruptedCount: vi.fn(() => 1),
    closeIfIdle: vi.fn(async () => true),
    close: vi.fn(async () => undefined),
    closeAll: vi.fn(async () => undefined),
  };
  const oldLive = { open: vi.fn(async () => undefined), action: vi.fn(async () => "agent-browser"), handBack: vi.fn(), closeForSession: vi.fn(), closeForOwner: vi.fn(), closeForBot: vi.fn(), closeAll: vi.fn() };
  const chrome = {
    current: () => true,
    service: {
      agentRpc: vi.fn(async (_target: unknown, _method: string, _params: unknown, beforeDispatch?: () => void) => { beforeDispatch?.(); return "chrome"; }),
      previewFrame: vi.fn(async () => ({ png: "frame", format: "jpeg" })),
      withSecretInput: vi.fn(async (_target: unknown, fn: () => Promise<unknown>) => fn()),
      heldBy: vi.fn((): string | null => null),
      interrupted: vi.fn(() => true),
      interruptedCount: vi.fn(() => 2),
      close: vi.fn(async () => undefined),
      fileChooserOffered: vi.fn(() => true),
      answerFileChooser: vi.fn(async () => true),
      download: vi.fn(() => ({ id: "d1" })),
    },
    live: { open: vi.fn(async () => undefined), action: vi.fn(async () => "chrome"), has: vi.fn((viewerId: string) => viewerId === "v-chrome"), handBack: vi.fn(), closeForSession: vi.fn(), closeForOwner: vi.fn(), closeForBot: vi.fn(), closeAll: vi.fn() },
    stream: { open: vi.fn(), closeForSession: vi.fn(), closeForOwner: vi.fn(), closeForBot: vi.fn(), closeAll: vi.fn(), recheck: vi.fn() },
    desktop: { open: vi.fn(), closeForSession: vi.fn(), closeForOwner: vi.fn(), closeForBot: vi.fn(), closeAll: vi.fn(), recheck: vi.fn() },
    desktopView: vi.fn(() => true),
    close: vi.fn(async () => undefined),
  };
  const runtime = new RuntimeRouter(old as unknown as BrowserRuntime, chrome as unknown as ChromeEngine, options);
  const live = new LiveRouter(oldLive as unknown as BrowserLive, chrome as unknown as ChromeEngine);
  return { old, oldLive, chrome, runtime, live };
}

describe("which engine runs a session", () => {
  it("is the new engine only for a spec that names a profile key", () => {
    expect(chromeTarget("s", CHROME)).toEqual({ session: "s", key: "bot:a" });
    expect(chromeTarget("s", AGENT_BROWSER)).toBeNull();
    expect(chromeTarget("s", { command: CHROME_ENGINE, args: [] })).toBeNull();
    expect(chromeTarget("s", undefined)).toBeNull();
  });

  it("gives a bot its own profile, a shared profile's bots one profile, and a temporary browser its session's", () => {
    expect(profileKey("a", "omb-a", { guest: false, partitionId: null })).toBe("bot:a");
    expect(profileKey("a", "omb-p", { guest: false, partitionId: "p1" })).toBe("shared:p1");
    expect(profileKey("a", "omb-a-guest-1", { guest: true, partitionId: null })).toBe("temp:omb-a-guest-1");
  });
});

describe("the runtime router", () => {
  it("logs a page action that failed on either engine by a reason code, and nothing for one that worked or for a read", async () => {
    const lines: string[] = [];
    const { old, chrome, runtime } = engines({ inputLog: createBrowserInputLog((line) => lines.push(line)), refusal: (_session, _spec, params) => (params as { name?: string }).name === "agent_browser_press" ? "Browser tools are paused while a person controls this browser." : null });
    const failure = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
    old.agentRpc.mockResolvedValueOnce(failure("Element not found: #pay-now. Verify the selector.") as never);
    await runtime.agentRpc("omb-a", AGENT_BROWSER, "tools/call", { name: "agent_browser_click", arguments: { selector: "#pay-now" } });
    chrome.service.agentRpc.mockResolvedValueOnce(failure("No element matches #card-number.") as never);
    await runtime.agentRpc("omb-b", CHROME, "tools/call", { name: "agent_browser_fill", arguments: { selector: "#card-number", text: "4111" } });
    old.agentRpc.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(runtime.agentRpc("omb-a", AGENT_BROWSER, "tools/call", { name: "agent_browser_type", arguments: { text: "typed words" } })).rejects.toThrow("socket hang up");
    await runtime.agentRpc("omb-a", AGENT_BROWSER, "tools/call", { name: "agent_browser_press", arguments: { key: "Enter" } });
    old.agentRpc.mockResolvedValueOnce(failure("Element not found: #pay-now.") as never);
    await runtime.agentRpc("omb-a", AGENT_BROWSER, "tools/call", { name: "agent_browser_get_text", arguments: { selector: "#pay-now" } });
    await runtime.agentRpc("omb-a", AGENT_BROWSER, "tools/call", { name: "agent_browser_click", arguments: { selector: "#ok" } });
    expect(lines).toEqual([
      "browser input: bot click dropped reason=target_not_found engine=agent-browser transport=tools session=omb-a",
      "browser input: bot fill dropped reason=target_not_found engine=chrome transport=tools session=omb-b",
      "browser input: bot type dropped reason=threw engine=agent-browser transport=tools session=omb-a",
      "browser input: bot press dropped reason=person_holds_control engine=agent-browser transport=tools session=omb-a",
    ]);
    expect(lines.join("\n")).not.toMatch(/pay-now|card-number|4111|typed words/);
  });

  it("sends a new-engine session's calls to the browser service and every other to agent-browser", async () => {
    const { old, chrome, runtime } = engines();
    await expect(runtime.agentRpc("s", CHROME, "tools/call", { name: "agent_browser_open" })).resolves.toBe("chrome");
    expect(chrome.service.agentRpc).toHaveBeenCalledWith({ session: "s", key: "bot:a" }, "tools/call", { name: "agent_browser_open" }, undefined, undefined);
    await expect(runtime.agentRpc("s", AGENT_BROWSER, "tools/list", {})).resolves.toBe("agent-browser");
    expect(old.agentRpc).toHaveBeenCalledOnce();
    expect(chrome.service.agentRpc).toHaveBeenCalledOnce();
  });

  it("takes a preview frame from the engine the spec names", async () => {
    const { old, chrome, runtime } = engines();
    await expect(runtime.previewFrame("s", async () => "relayed", CHROME)).resolves.toEqual({ png: "frame", format: "jpeg" });
    await expect(runtime.previewFrame("s", async () => "relayed", AGENT_BROWSER)).resolves.toBe("relayed");
    expect(chrome.service.previewFrame).toHaveBeenCalledOnce();
    await runtime.previewFrame("s", async () => "relayed", CHROME, "room");
    expect(chrome.service.previewFrame).toHaveBeenLastCalledWith("s", "room");
    expect(old.previewFrame).toHaveBeenCalledOnce();
  });

  it("leaves idle closing of new-engine browsers to the service", async () => {
    const { old, runtime } = engines();
    await expect(runtime.closeIfIdle("s", 1000, CHROME)).resolves.toBe(false);
    expect(old.closeIfIdle).not.toHaveBeenCalled();
    await expect(runtime.closeIfIdle("s", 1000, AGENT_BROWSER)).resolves.toBe(true);
    expect(old.closeIfIdle).toHaveBeenCalledWith("s", 1000, AGENT_BROWSER);
  });

  /** As server/host/browser.ts wires it. */
  const onHost = (host: EgressHost) => {
    const egress = new BrowserEgress();
    egress.configure({ host, config: () => ({}), ownership: { botOwned: async () => false } as unknown as ListenerOwnership, listeners: new OwnListeners(host, { env: {}, streamPorts: () => [], devToolsPorts: () => [] }) });
    return engines({ refusal: (_session, spec, params) => (attachesToChrome(spec.env) ? null : egress.callRefusal(params)) });
  };
  const OPENS_REDDIT = [
    { name: "agent_browser_open", arguments: { url: "https://www.reddit.com/r/test/" } },
    { name: "agent_browser_navigate", arguments: { url: "old.reddit.com/r/test" } },
    { name: "agent_browser_tabs", arguments: { action: "new", url: "https://i.redd.it/a.png" } },
    { name: "agent_browser_tab_new", arguments: { url: "https://www.reddit.com/" } },
  ];

  it("tells a bot on MausBot Cloud why its browser doesn't open Reddit, on either engine, without reaching it", async () => {
    const { old, chrome, runtime } = onHost("cloud");
    for (const spec of [AGENT_BROWSER, CHROME]) {
      for (const call of OPENS_REDDIT) {
        await expect(runtime.agentRpc("s", spec, "tools/call", call), `${spec.command} ${call.name}`).resolves.toEqual({ isError: true, content: [{ type: "text", text: REDDIT_REFUSAL }] });
      }
    }
    expect(old.agentRpc).not.toHaveBeenCalled();
    expect(chrome.service.agentRpc).not.toHaveBeenCalled();
    await expect(runtime.agentRpc("s", CHROME, "tools/call", { name: "agent_browser_open", arguments: { url: "https://example.com/" } })).resolves.toBe("chrome");
    await expect(runtime.agentRpc("s", AGENT_BROWSER, "tools/list", OPENS_REDDIT[0])).resolves.toBe("agent-browser");
  });

  it("opens Reddit on the desktop, on a self-hosted server and in the person's own Chrome", async () => {
    for (const host of ["desktop", "server"] as const) {
      const { old, chrome, runtime } = onHost(host);
      for (const call of OPENS_REDDIT) {
        await expect(runtime.agentRpc("s", AGENT_BROWSER, "tools/call", call)).resolves.toBe("agent-browser");
        await expect(runtime.agentRpc("s", CHROME, "tools/call", call)).resolves.toBe("chrome");
      }
      expect(old.agentRpc).toHaveBeenCalledTimes(OPENS_REDDIT.length);
      expect(chrome.service.agentRpc).toHaveBeenCalledTimes(OPENS_REDDIT.length);
    }
    const { runtime } = onHost("cloud");
    const myChrome = { ...AGENT_BROWSER, env: { ...AGENT_BROWSER.env, AGENT_BROWSER_AUTO_CONNECT: "1" } };
    await expect(runtime.agentRpc("s", myChrome, "tools/call", OPENS_REDDIT[0])).resolves.toBe("agent-browser");
  });

  it("refusal and afterCall see the session, and afterCall the call", async () => {
    const refused: string[] = [];
    const afterCall = vi.fn((_session: string, _spec: unknown, result: unknown) => ({ after: result }));
    const { old, runtime } = engines({
      refusal: (session) => { refused.push(session); return null; },
      annotate: (_spec, result) => ({ annotated: result }),
      afterCall,
    });
    await expect(runtime.agentRpc("s1", AGENT_BROWSER, "tools/call", { name: "agent_browser_snapshot" })).resolves.toEqual({ after: { annotated: "agent-browser" } });
    expect(refused).toEqual(["s1"]);
    expect(afterCall).toHaveBeenCalledWith("s1", AGENT_BROWSER, { annotated: "agent-browser" }, { name: "agent_browser_snapshot" });
    await expect(runtime.agentRpc("s1", AGENT_BROWSER, "tools/list", {}), "a listing is neither refused nor passed on").resolves.toBe("agent-browser");
    expect(refused).toEqual(["s1"]);
    expect(afterCall).toHaveBeenCalledOnce();
    expect(old.agentRpc).toHaveBeenCalledTimes(2);
  });

  it("asks the server's room before an opt-in engine's tool call, and a call it has no room for never reaches it", async () => {
    let full: string | null = "No room for another browser.";
    const asked: string[] = [];
    const { old, chrome, runtime } = engines({ room: async (session) => { asked.push(session); return full; } });
    const refused = { isError: true, content: [{ type: "text", text: "No room for another browser." }] };
    await expect(runtime.agentRpc("s", CHROME, "tools/call", { name: "agent_browser_open" })).resolves.toEqual(refused);
    // agent-browser asks the same room through its own BrowserRoom, after its count of browsers
    await expect(runtime.agentRpc("s1", AGENT_BROWSER, "tools/call", { name: "agent_browser_open" })).resolves.toBe("agent-browser");
    await expect(runtime.agentRpc("s", CHROME, "tools/list", {}), "a listing opens no browser").resolves.toBe("chrome");
    expect(asked).toEqual(["s"]);
    expect([old.agentRpc.mock.calls.length, chrome.service.agentRpc.mock.calls.length]).toEqual([1, 1]);
    full = null;
    await expect(runtime.agentRpc("s", CHROME, "tools/call", { name: "agent_browser_open" })).resolves.toBe("chrome");
    expect(asked).toEqual(["s", "s"]);
  });

  it("asks afterClaim once beforeDispatch has claimed, and its refusal reaches neither engine", async () => {
    const order: string[] = [];
    let refuse: string | null = null;
    const { old, chrome, runtime } = engines({ afterClaim: (session) => { order.push(`afterClaim ${session}`); return refuse; } });
    const claim = () => { order.push("claim"); };
    await expect(runtime.agentRpc("s1", AGENT_BROWSER, "tools/call", { name: "agent_browser_snapshot" }, claim)).resolves.toBe("agent-browser");
    expect(order).toEqual(["claim", "afterClaim s1"]);
    refuse = "Not this conversation.";
    const refused = { isError: true, content: [{ type: "text", text: "Not this conversation." }] };
    let reached = 0;
    old.agentRpc.mockImplementationOnce(async (_session, _spec, _method, _params, beforeDispatch) => { beforeDispatch?.(); reached++; return "agent-browser"; });
    await expect(runtime.agentRpc("s1", AGENT_BROWSER, "tools/call", { name: "agent_browser_snapshot" }, claim)).resolves.toEqual(refused);
    chrome.service.agentRpc.mockImplementationOnce(async (_target, _method, _params, beforeDispatch) => { beforeDispatch?.(); reached++; return "chrome"; });
    await expect(runtime.agentRpc("s", CHROME, "tools/call", { name: "agent_browser_snapshot" }, claim)).resolves.toEqual(refused);
    expect(reached, "nothing after the claim ran").toBe(0);
    order.length = 0;
    await expect(runtime.agentRpc("s1", AGENT_BROWSER, "tools/list", {}, claim), "a listing is not judged").resolves.toBe("agent-browser");
    expect(order).toEqual(["claim"]);
    const taken = () => { throw new Error("another thread is using this browser"); };
    await expect(runtime.agentRpc("s1", AGENT_BROWSER, "tools/call", { name: "agent_browser_snapshot" }, taken), "beforeDispatch's own refusal is unchanged").rejects.toThrow("another thread is using this browser");
  });

  it("lists the script tool on both engines, after the tools that open and read a page, and leaves the engine's list as it was", async () => {
    const { old, chrome, runtime } = engines();
    const listed = { tools: [{ name: "agent_browser_open" }, { name: "agent_browser_snapshot" }, { name: "agent_browser_click" }] };
    old.agentRpc.mockResolvedValue(listed as never);
    chrome.service.agentRpc.mockResolvedValue(listed as never);
    for (const spec of [AGENT_BROWSER, CHROME]) {
      const result = await runtime.agentRpc("s", spec, "tools/list", {}) as { tools: Array<{ name: string; description?: string }> };
      expect(result.tools.map((tool) => tool.name)).toEqual(["agent_browser_open", "agent_browser_snapshot", SCRIPT_TOOL, "agent_browser_click"]);
      // Each engine's description names the selectors that engine takes.
      expect(result.tools[2]!.description!.includes("role=button")).toBe(spec === CHROME);
    }
    expect(listed.tools).toHaveLength(3);
  });

  it("runs a script's steps as ordinary calls through its own gates on either engine: one step refused stops the script, and says so", async () => {
    const answer = (text: string) => ({ content: [{ type: "text", text }] });
    for (const [spec, engine] of [[AGENT_BROWSER, "agent-browser"], [CHROME, "chrome"]] as const) {
      const lines: string[] = [];
      const claims: string[] = [];
      const seen: string[] = [];
      const { old, chrome, runtime } = engines({
        inputLog: createBrowserInputLog((line) => lines.push(line)),
        refusal: (_session, _spec, params) => { seen.push((params as { name: string }).name); return (params as { arguments?: { url?: string } }).arguments?.url?.includes("reddit.com") ? REDDIT_REFUSAL : null; },
        vet: (_session, _spec, params) => ((params as { arguments?: { selector?: string } }).arguments?.selector === "#vetted" ? Promise.resolve("That element is off limits.") : null),
        afterCall: (_session, _spec, result) => ({ ...result as object, content: [...(result as { content: unknown[] }).content, { type: "text", text: "(noted)" }] }),
      });
      const reply = async (_a: unknown, ...rest: unknown[]) => {
        const [params, beforeDispatch] = (engine === "chrome" ? rest.slice(1) : rest.slice(2)) as [{ name: string }, (() => void) | undefined];
        beforeDispatch?.();
        return answer(`ran ${params.name}`);
      };
      old.agentRpc.mockImplementation(reply as never);
      chrome.service.agentRpc.mockImplementation(reply as never);
      const reached = () => (engine === "chrome" ? chrome.service.agentRpc : old.agentRpc).mock.calls.map((call) => ((engine === "chrome" ? call[2] : call[3]) as { name: string; arguments: unknown }));
      const run = (script: string) => runtime.agentRpc("s", spec, "tools/call", { name: SCRIPT_TOOL, arguments: { script } }, () => claims.push("claimed")) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

      const done = await run(`const said = await page.fill("#name", "Ada");\nreturn said;`);
      expect(done.isError, engine).toBeUndefined();
      // The step's answer came back through annotate and afterCall, as a single call's does.
      expect(done.content[0]!.text).toContain("Returned: ran agent_browser_fill\n(noted)");
      expect(reached()[0]).toEqual({ name: "agent_browser_fill", arguments: { selector: "#name", text: "Ada" } });
      // The script itself is not a call any gate sees; its steps are, each claiming the session as a call does.
      expect(seen).not.toContain(SCRIPT_TOOL);
      expect(claims.length).toBe(reached().length);

      const before = reached().length;
      const refused = await run(`await page.click("#ok");\nawait page.open("https://www.reddit.com/r/all");\nawait page.click("#never");`);
      expect(refused.isError, engine).toBe(true);
      expect(refused.content[0]!.text).toContain(`The script stopped at line 2: Step 2 (open) failed: ${REDDIT_REFUSAL}`);
      expect(refused.content[0]!.text).toMatch(/Steps: 1 click \d+ms, 2 open \d+ms \(failed\)\./u);
      // This engine's answer says nothing of what the click did to the page, so the click waits for a load as well.
      expect(reached().slice(before).map((call) => call.name)).toEqual(["agent_browser_click", engine === "chrome" ? "agent_browser_wait" : "agent_browser_wait_for_load", "agent_browser_snapshot", ...(engine === "chrome" ? [] : ["agent_browser_get_url"])]);

      const vetted = await run(`await page.click("#vetted");`);
      expect(vetted.content[0]!.text).toContain("Step 1 (click) failed: That element is off limits.");
      // A refused step is logged as that step's own failure, by the engine it was for.
      expect(lines).toContain(`browser input: bot click dropped reason=engine_error engine=${engine} transport=tools session=s`);
    }
  });

  it("answers a script as the step would be answered when beforeDispatch refuses the turn", async () => {
    const { runtime } = engines();
    const taken = () => { throw Object.assign(new Error("another thread is using this browser — pause browser work until that thread finishes"), { status: 409 }); };
    await expect(runtime.agentRpc("s1", CHROME, "tools/call", { name: SCRIPT_TOOL, arguments: { script: `await page.click("#go");` } }, taken)).rejects.toMatchObject({ status: 409 });
  });

  it("answers who holds a session and what was interrupted across both engines", () => {
    const { chrome, runtime } = engines();
    expect(runtime.heldBy("s")).toBe("person");
    chrome.service.heldBy.mockReturnValue("viewer-1");
    expect(runtime.heldBy("s")).toBe("viewer-1");
    expect(runtime.interrupted("s")).toBe(true);
    expect(runtime.interruptedCount()).toBe(3);
  });
});

describe("the live view router", () => {
  it("opens a new-engine session's viewer on the v1 adapter, without the spec, and any other on agent-browser's", async () => {
    const { oldLive, chrome, live } = engines();
    const res = {} as never;
    const isCurrent = () => true;
    await live.open({ botId: "a", session: "s", spec: CHROME, owner: "o", isCurrent, res });
    expect(chrome.live.open).toHaveBeenCalledWith({ botId: "a", session: "s", owner: "o", isCurrent, res });
    await live.open({ botId: "a", session: "s", spec: AGENT_BROWSER, owner: "o", isCurrent, res });
    expect(oldLive.open).toHaveBeenCalledOnce();
  });

  it("sends an action to the engine whose viewer sent it", async () => {
    const { oldLive, live } = engines();
    await expect(live.action({ viewerId: "v-chrome", botId: "a", owner: "o", body: { type: "take" } })).resolves.toBe("chrome");
    await expect(live.action({ viewerId: "v-old", botId: "a", owner: "o", body: { type: "take" } })).resolves.toBe("agent-browser");
    expect(oldLive.action).toHaveBeenCalledOnce();
  });

  it("closes viewers on both engines, streams included, and streams no longer allowed", () => {
    const { oldLive, chrome, live } = engines();
    live.closeForSession("s");
    live.closeForOwner("o");
    live.closeAll();
    live.recheck();
    expect(chrome.stream.recheck).toHaveBeenCalledOnce();
    expect(chrome.live.closeForSession).toHaveBeenCalledWith("s");
    expect(chrome.stream.closeForSession).toHaveBeenCalledWith("s");
    expect(chrome.stream.closeForOwner).toHaveBeenCalledWith("o");
    expect(oldLive.closeForSession).toHaveBeenCalledWith("s");
    expect(chrome.live.closeAll).toHaveBeenCalledOnce();
    expect(chrome.stream.closeAll).toHaveBeenCalledOnce();
    expect(oldLive.closeAll).toHaveBeenCalledOnce();
    expect(chrome.desktop.recheck).toHaveBeenCalledOnce();
    expect(chrome.desktop.closeForSession).toHaveBeenCalledWith("s");
    expect(chrome.desktop.closeForOwner).toHaveBeenCalledWith("o");
    expect(chrome.desktop.closeAll).toHaveBeenCalledOnce();
  });

  it("opens a desktop view only for a new-engine session on a server that runs browsers on a display", () => {
    const { chrome, live } = engines();
    const request = { botId: "a", owner: "o", person: "p", canOperate: true, req: {} as never, socket: {} as never, head: Buffer.alloc(0), isCurrent: () => true };
    expect(live.desktop({ session: "s", spec: AGENT_BROWSER, ...request })).toBe(false);
    chrome.desktopView.mockReturnValueOnce(false);
    expect(live.desktop({ session: "s", spec: CHROME, ...request })).toBe(false);
    expect(chrome.desktop.open).not.toHaveBeenCalled();
    expect(live.desktop({ session: "s", spec: CHROME, ...request })).toBe(true);
    expect(chrome.desktop.open).toHaveBeenCalledWith({ ...request, target: { session: "s", key: "bot:a" } });
  });

  it("streams, takes uploads for and serves downloads of new-engine sessions only", async () => {
    const { chrome, live } = engines();
    const request = { botId: "a", owner: "o", canOperate: true, params: new URLSearchParams(), req: {} as never, socket: {} as never, head: Buffer.alloc(0), isCurrent: () => true, restartRefusal: () => null };
    expect(live.stream({ session: "s", spec: AGENT_BROWSER, ...request })).toBe(false);
    expect(chrome.stream.open).not.toHaveBeenCalled();
    expect(live.stream({ session: "s", spec: CHROME, ...request })).toBe(true);
    expect(chrome.stream.open).toHaveBeenCalledWith({ ...request, target: { session: "s", key: "bot:a" } });
    expect(live.fileChooserOffered({ session: "s", spec: AGENT_BROWSER }, "o", "c")).toBe(false);
    expect(live.fileChooserOffered({ session: "s", spec: CHROME }, "o", "c")).toBe(true);
    expect(chrome.service.fileChooserOffered).toHaveBeenCalledWith("s", "o", "c");
    await expect(live.answerFileChooser({ session: "s", spec: AGENT_BROWSER }, "o", "c", [])).resolves.toBe(false);
    await expect(live.answerFileChooser({ session: "s", spec: CHROME }, "o", "c", ["/f"])).resolves.toBe(true);
    expect(chrome.service.answerFileChooser).toHaveBeenCalledWith("s", "o", "c", ["/f"]);
    expect(live.download({ session: "s", spec: AGENT_BROWSER }, "d1")).toBeUndefined();
    expect(live.download({ session: "s", spec: CHROME }, "d1")).toEqual({ id: "d1" });
  });
});

describe("the new engine's minute", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  function engine() {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-chrome-engine-"));
    const value = new ChromeEngine({ dataDir, host: "container", env: {}, platform: "linux", egressPort: async () => 0, idleMs: () => 180_000, egressNotice: () => null });
    cleanups.push(async () => { await value.close(); await removeTempDir(dataDir); });
    const closeIdle = vi.spyOn(value.service, "closeIdle").mockResolvedValue([]);
    const registry = new ProcessRegistry(browserRoot(dataDir));
    const launched = () => registry.add({ pid: process.pid, startTime: null, userDataDir: join(browserRoot(dataDir), "profiles", "p"), ownerPid: process.pid, launchedAt: new Date().toISOString() });
    return { value, closeIdle, launched, exited: () => registry.remove(process.pid) };
  }

  it("closes idle browsers every minute while the engine is in use", async () => {
    vi.useFakeTimers();
    const { value, closeIdle } = engine();
    value.start({ inUse: true, prepare: false });
    expect(closeIdle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(closeIdle).toHaveBeenCalledTimes(3);
  });

  it("keeps closing idle browsers once switched off while a Chrome it started still runs, and does nothing once none does", async () => {
    vi.useFakeTimers();
    const { value, closeIdle, launched, exited } = engine();
    value.start({ inUse: false, prepare: false });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(closeIdle).not.toHaveBeenCalled();
    launched();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closeIdle).toHaveBeenCalledTimes(1);
    value.start({ inUse: true, prepare: false });
    value.start({ inUse: false, prepare: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closeIdle).toHaveBeenCalledTimes(3);
    exited();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(closeIdle).toHaveBeenCalledTimes(3);
  });
});

describe("which backend a profile's browser starts on", () => {
  const local = { kind: "local" } as Backend;
  const pane = (available: boolean) => ({ kind: "pane", available }) as unknown as PaneBackend;

  it("stays on the local Chrome unless the pane is wanted and the desktop app shows panes", () => {
    expect(backendFor(local, undefined)).toBe(local);
    expect(backendFor(local, { backend: pane(true), wanted: () => false })).toBe(local);
    expect(backendFor(local, { backend: pane(false), wanted: () => true })).toBe(local);
    const shown = pane(true);
    expect(backendFor(local, { backend: shown, wanted: () => true })).toBe(shown);
  });
});

describe("a Chrome engine whose bots can move between Chrome and Brave", () => {
  const engine = async (run: (value: ChromeEngine, posted: Array<{ op?: string }>, backend: PaneBackend) => Promise<void>) => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-chrome-engine-"));
    const posted: Array<{ op?: string }> = [];
    const backend = new PaneBackend(new PaneLink({ on: () => undefined, postMessage: (message) => posted.push(message) }), dataDir, async () => 0);
    const value = new ChromeEngine({ dataDir, host: "desktop", env: {}, platform: "linux", egressPort: async () => 0, idleMs: () => 180_000, egressNotice: () => null, pane: { backend, wanted: () => false } });
    try { await run(value, posted, backend); }
    finally { await value.close(); await removeTempDir(dataDir); }
  };

  it("clears a deleted bot's pane partition once, after both of its browsers have stopped", () => engine(async (value, posted, backend) => {
    vi.spyOn(backend, "used").mockReturnValue(true);
    const stops = new Map<string, () => void>();
    vi.spyOn(value.service, "erase").mockImplementation((key) => new Promise((resolve) => { stops.set(key, resolve); }));
    const erased = value.erase({ kind: "bot", id: "a", partitionId: "" });
    const cleared = () => posted.filter((message) => message.op === "erase").length;
    stops.get("bot:a@brave")!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(cleared()).toBe(0);
    stops.get("bot:a")!();
    expect(await erased).toBe(true);
    expect(cleared()).toBe(1);
  }));

  it("writes an imported sign-in to one browser, and refuses the rest after a switch", () => engine(async (value) => {
    let brave = false;
    vi.spyOn(value.launcher, "startsBrave").mockImplementation(() => brave);
    const written: string[] = [];
    vi.spyOn(value.service, "running").mockImplementation(async (profile) => ({ browser: { connection: { root: { send: async () => { written.push(profile.key); brave = true; } } } } }) as never);
    const cookies = Array.from({ length: 1_000 }, (_, n) => ({ name: `c${n}`, value: "v", domain: "example.com", path: "/", secure: true, httpOnly: false }));
    const result = await value.cookieSink({ session: "s", key: "bot:a" }).write(cookies as never);
    expect(written).toEqual(["bot:a"]);
    expect(result.refused).toBeGreaterThan(0);
    expect(result.written + result.refused).toBe(1_000);
  }));
});

describe("deleting a bot's browser on the desktop app, pane off", () => {
  it("does what it did without the pane: nothing for a profile that never ran, and no partition", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-chrome-engine-"));
    const posted: object[] = [];
    const link = new PaneLink({ on: () => undefined, postMessage: (message) => posted.push(message) });
    const value = new ChromeEngine({
      dataDir, host: "desktop", env: {}, platform: "darwin", egressPort: async () => 0, idleMs: () => 180_000, egressNotice: () => null,
      pane: { backend: new PaneBackend(link, dataDir, async () => 0), wanted: () => false },
    });
    const erase = vi.spyOn(value.service, "erase");
    try {
      expect(await value.erase({ kind: "bot", id: "a", partitionId: "" })).toBe(true);
      expect(await value.erase({ kind: "profile", id: "p", partitionId: "p1" })).toBe(true);
      expect(erase).not.toHaveBeenCalled();
      expect(existsSync(join(browserRoot(dataDir), "workspace-id"))).toBe(false);
      expect(posted).toEqual([{ type: "openmausbot:browser-pane", op: "hello" }]);
    } finally {
      await value.close();
      await removeTempDir(dataDir);
    }
  });
});

describe("the new engine's desktop view", () => {
  it.skipIf(process.platform === "win32")("never looks for bubblewrap while the setting is off, and looks once when it is on", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-chrome-engine-"));
    const bin = join(dataDir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "Xvnc"), "", { mode: 0o755 });
    let on = false;
    const probeBwrap = vi.fn(() => "/usr/bin/bwrap");
    const value = new ChromeEngine({ dataDir, host: "container", env: { PATH: bin }, platform: "linux", egressPort: async () => 0, idleMs: () => 180_000, egressNotice: () => null, cloudDisplay: () => on, probeBwrap });
    try {
      expect(value.summary()).not.toHaveProperty("desktopView");
      expect(value.desktopView()).toBe(false);
      expect(probeBwrap).not.toHaveBeenCalled();
      on = true;
      value.desktopView();
      value.desktopView();
      expect(probeBwrap).toHaveBeenCalledTimes(1);
    } finally {
      await value.close();
      await removeTempDir(dataDir);
    }
  });

  it("stays inert on a server without Xvnc, the setting on: no lookup at start, no bubblewrap probe, no desktop view", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-chrome-engine-"));
    const probeBwrap = vi.fn(() => "/usr/bin/bwrap");
    const value = new ChromeEngine({ dataDir, host: "container", env: { PATH: join(dataDir, "no-such-bin") }, platform: "linux", egressPort: async () => 0, idleMs: () => 180_000, egressNotice: () => null, cloudDisplay: () => true, probeBwrap });
    try {
      expect(value.desktopView()).toBe(false);
      expect(value.summary()).not.toHaveProperty("desktopView");
      expect(probeBwrap).not.toHaveBeenCalled();
      expect(value.displays.numbers()).toEqual([]);
    } finally {
      await value.close();
      await removeTempDir(dataDir);
    }
  });
});

describe("where a bot's browser shows: a desktop pane, a private display, or pictures of a headless Chrome", () => {
  const local = { kind: "local" } as Backend;
  const engines: ChromeEngine[] = [];
  const folders: string[] = [];
  afterEach(async () => {
    for (const engine of engines.splice(0)) await engine.close();
    for (const folder of folders.splice(0)) await removeTempDir(folder);
  });

  /** An engine on `host` with Xvnc on PATH (or not), the display setting, and the desktop app's panes when it has them. */
  function surfaceOf({ host, xvnc = true, cloudDisplay, pane }: { host: "desktop" | "container"; xvnc?: boolean; cloudDisplay: boolean; pane?: { available: boolean; wanted: boolean } }) {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-chrome-engine-"));
    folders.push(dataDir);
    const bin = join(dataDir, "bin");
    mkdirSync(bin);
    if (xvnc) writeFileSync(join(bin, "Xvnc"), "", { mode: 0o755 });
    const paneOption = pane ? { backend: { kind: "pane", available: pane.available, fallBackTo: () => undefined, used: () => false } as unknown as PaneBackend, wanted: () => pane.wanted } : undefined;
    const engine = new ChromeEngine({
      dataDir, host, env: { PATH: bin }, platform: "linux", egressPort: async () => 0, idleMs: () => 180_000, egressNotice: () => null,
      cloudDisplay: () => cloudDisplay, probeBwrap: () => "/usr/bin/bwrap", ...(paneOption ? { pane: paneOption } : {}),
    });
    engines.push(engine);
    const backend = backendFor(local, paneOption);
    return backend !== local ? "pane" : engine.desktopView() ? "display" : "pictures";
  }

  it.skipIf(process.platform === "win32")("takes the pane on the desktop app when it is on, and never a display there", () => {
    expect(surfaceOf({ host: "desktop", cloudDisplay: false, pane: { available: true, wanted: true } })).toBe("pane");
    expect(surfaceOf({ host: "desktop", cloudDisplay: true, pane: { available: true, wanted: true } })).toBe("pane");
    expect(surfaceOf({ host: "desktop", cloudDisplay: true, pane: { available: true, wanted: false } })).toBe("pictures");
    expect(surfaceOf({ host: "desktop", cloudDisplay: true, pane: { available: false, wanted: true } })).toBe("pictures");
  });

  it.skipIf(process.platform === "win32")("takes a display on a server with the setting on and Xvnc, and pictures otherwise", () => {
    expect(surfaceOf({ host: "container", cloudDisplay: true })).toBe("display");
    expect(surfaceOf({ host: "container", cloudDisplay: true, xvnc: false })).toBe("pictures");
    expect(surfaceOf({ host: "container", cloudDisplay: false })).toBe("pictures");
    // A server has no app to host a pane, so the pane setting on it changes nothing.
    expect(surfaceOf({ host: "container", cloudDisplay: true, pane: { available: false, wanted: true } })).toBe("display");
  });
});
