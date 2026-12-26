// GitHub Copilot sessions as OpenMausBot's ACP runtime drives them, on a stand-in for the SDK.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import * as fakeSdk from "../../testing/fake-copilot-sdk.ts";
import type { FakeCopilot } from "../../testing/fake-copilot-sdk.ts";
import { CopilotHost } from "./host.ts";
import { startCopilot, type CopilotSdk } from "./sdk.ts";

const sdk = fakeSdk as unknown as CopilotSdk;
/** A model of the person's own. */
const LLAMA = { providers: [{ provider: { name: "local", baseUrl: "http://127.0.0.1:1/v1" } }], models: [{ provider: "local", id: "llama", name: "Llama" }] };

let scratch: string;
let host: CopilotHost | undefined;
let sent: Array<{ method: string; params: any }>;
let answer: (method: string, params: any) => unknown;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "omb-copilot-"));
  sent = [];
  answer = () => { throw new Error("nobody answers"); };
});

afterEach(async () => {
  vi.useRealTimers();
  await host?.closeAll();
  host = undefined;
  await removeTempDir(scratch);
});

const calls = (call?: string): any[] => (existsSync(join(scratch, "calls.jsonl")) ? readFileSync(join(scratch, "calls.jsonl"), "utf8").trim().split("\n") : [])
  .map((line) => JSON.parse(line)).filter((entry) => !call || entry.call === call);

function start(script: FakeCopilot = {}, environment: Record<string, string> = {}): CopilotHost {
  const env = { HOME: scratch, FAKE_COPILOT: JSON.stringify(script), FAKE_COPILOT_LOG: join(scratch, "calls.jsonl"), ...environment };
  const client = startCopilot({ sdk, command: { path: "/cli/copilot", args: [] }, env, cwd: scratch, version: "1.2.3" });
  client.catch(() => {});
  host = new CopilotHost({
    sdk, client, env,
    peer: {
      notify: (method, params) => { sent.push({ method, params }); },
      request: async (method, params) => { sent.push({ method, params }); return answer(method, params); },
    },
  });
  return host;
}

const call = (method: string, params: Record<string, unknown>) => host!.request(method, params) as Promise<any>;
const set = (sessionId: string, configId: string, value: string) => call("session/set_config_option", { sessionId, configId, value });
const prompt = (sessionId: string, text: string) => call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
const current = (reply: { configOptions: any[] }, id: string) => reply.configOptions.find((option) => option.id === id)?.currentValue;

async function open(script: FakeCopilot = {}, access = "ask", params: Record<string, unknown> = {}): Promise<string> {
  start(script);
  await call("initialize", { clientInfo: { name: "openmausbot" } });
  const { sessionId } = await call("session/new", { cwd: scratch, mcpServers: [], ...params });
  await set(sessionId, "mode", access);
  return sessionId;
}

const updates = (kind?: string): any[] => sent.filter(({ method }) => method === "session/update").map(({ params }) => params.update).filter((update) => !kind || update.sessionUpdate === kind);
const said = () => updates("agent_message_chunk").map((update) => update.content.text ?? "").join("");
const asked = (method = "session/request_permission") => sent.filter((message) => message.method === method).map(({ params }) => params);
const notices = () => asked("_copilot/notice").map(({ message }) => message);
const pick = (optionId: string) => () => ({ outcome: { outcome: "selected", optionId } });

describe("a Copilot turn", () => {
  it("streams the reply once and counts what it used", async () => {
    const id = await open({ turns: { hello: [{ think: "Let me see." }, { say: "Hi there." }] } });
    const result = await prompt(id, "hello");
    expect(result).toEqual({ stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234, cachedReadTokens: 1000 } });
    expect(said()).toBe("Hi there.");
    expect(updates("agent_thought_chunk").map((update) => update.content.text)).toEqual(["Let me see."]);
  });

  it("shows a command with its output, without the line Copilot adds for the model", async () => {
    const id = await open({ turns: { list: [{ shell: "ls", output: "a.txt\n", asks: false }, { shell: "false", exit: 1, asks: false }] } });
    await prompt(id, "list");
    expect(updates("tool_call")).toMatchObject([{ title: "ls", kind: "execute", rawInput: { command: "ls" } }, { title: "false" }]);
    expect(updates("tool_call_update").filter(({ status }) => status !== "in_progress")).toMatchObject([
      { status: "completed", rawOutput: "a.txt" }, { status: "failed" },
    ]);
  });

  it("ends with the failure Copilot reports, and tells a missing sign-in from other refusals", async () => {
    const quota = { errorType: "quota", message: "You have used all premium requests." };
    const id = await open({ turns: { quota: [{ fail: quota }], refused: [{ fail: { errorType: "authorization", message: "Not allowed." } }] } });
    await expect(prompt(id, "quota")).rejects.toMatchObject({ message: quota.message, data: { copilot: "usage_limit" } });
    await expect(prompt(id, "refused")).rejects.toMatchObject({ message: "Not allowed.", data: { copilot: "account_refused" } });
    await expect(prompt(id, "again")).resolves.toMatchObject({ stopReason: "end_turn" });

    await host!.closeAll();
    const out = await open({ account: null, turns: { hello: [{ fail: { errorType: "authentication", message: "401" } }] } });
    await expect(prompt(out, "hello")).rejects.toMatchObject({ data: { copilot: "signed_out" } });
  });

  it("goes on after an error Copilot got over, for as long as it works", async () => {
    const gate = join(scratch, "gate");
    const id = await open({ turns: { hello: [{ event: { type: "session.error", data: { errorType: "query", message: "A model call failed." } } }, { say: "Second try. " }, { waitFor: gate }, { say: "Done." }] } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let over = false;
    const turn = prompt(id, "hello").finally(() => { over = true; });
    await vi.waitFor(() => { expect(said()).toBe("Second try. "); });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(over).toBe(false);
    writeFileSync(gate, "");
    await vi.waitFor(() => { expect(over).toBe(true); });
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(said()).toBe("Second try. \n\nDone.");
  });

  it("says so when Copilot never takes the message up, and takes the next one", async () => {
    const id = await open({ loses: ["hello"] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lost = prompt(id, "hello").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await lost).toMatchObject({ message: expect.stringContaining("did not take"), data: { copilot: "other" } });
    vi.useRealTimers();
    await expect(prompt(id, "once more")).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it("shows Copilot's own warnings beside the reply, each once", async () => {
    const warning = { event: { type: "session.warning", data: { warningType: "x", message: "A hook is slow.", url: "https://docs.github.com/x" } } };
    const id = await open({ turns: { hello: [warning, warning, { say: "Done." }] } });
    await prompt(id, "hello");
    expect(notices()).toEqual(["A hook is slow. https://docs.github.com/x"]);
    expect(said()).toBe("Done.");
  });

  it("sends the prompt behind a command or skill of Copilot's own, and any other slash as it was typed", async () => {
    const id = await open({ commands: [
      { name: "review", kind: "builtin", answer: { kind: "agent-prompt", prompt: "Review these changes:" } },
      { name: "docs:tidy", kind: "skill", answer: { kind: "agent-prompt", prompt: "Tidy up the docs." } },
      { name: "research", kind: "builtin", answer: { kind: "text", text: "Usage: /research <topic>" } },
      { name: "exit", kind: "builtin", answer: { kind: "completed" } },
    ] });
    for (const text of ["/review the login page", "/Tidy", "/exit", "/tmp/notes.md is the file"]) await prompt(id, text);
    expect(calls("send").map((entry) => entry.prompt)).toEqual(["Review these changes: the login page", "Tidy up the docs.", "/exit", "/tmp/notes.md is the file"]);
    await expect(prompt(id, "/research")).rejects.toMatchObject({ message: "Usage: /research <topic>" });
  });

  it("shows the plan Copilot keeps", async () => {
    const id = await open({ turns: { plan: [{ event: { type: "session.todos_changed", ephemeral: true } }, { say: "Planned." }] } });
    await prompt(id, "plan");
    expect(updates("plan")[0].entries).toMatchObject([{ content: "Read the brief", status: "completed" }, { content: "Write the report", status: "in_progress" }]);
  });
});

describe("Copilot's approvals", () => {
  it("puts a command to the person and runs it on their yes", async () => {
    const id = await open({ turns: { go: [{ shell: "npm publish", output: "published\n" }, { say: "Published." }] } });
    answer = pick("allow_once");
    await prompt(id, "go");
    expect(asked()).toMatchObject([{ sessionId: id, toolCall: { title: "npm publish", kind: "execute", rawInput: { command: "npm publish", justification: "Run it" } } }]);
    expect(asked()[0].options.map((option: any) => option.optionId)).toEqual(["allow_once", "allow_always", "reject_once"]);
    expect(calls("permission")).toMatchObject([{ answer: { kind: "approve-once" } }]);
    expect(said()).toBe("Published.");
  });

  it("remembers a yes for the chat only for that command", async () => {
    const id = await open({ turns: { go: [{ shell: "npm publish" }] } });
    answer = pick("allow_always");
    await prompt(id, "go");
    expect(calls("permission")[0].answer).toEqual({ kind: "approve-for-session", approval: { kind: "commands", commandIdentifiers: ["npm"] } });
  });

  it("lets the turn go on after a no", async () => {
    const id = await open({ turns: { go: [{ shell: "rm -rf build" }, { say: "I left it alone." }] } });
    answer = pick("reject_once");
    await expect(prompt(id, "go")).resolves.toMatchObject({ stopReason: "end_turn" });
    // A no without words makes Copilot give the whole turn up.
    expect(calls("permission")[0].answer).toEqual({ kind: "reject", feedback: "The user declined this action." });
    expect(said()).toBe("I left it alone.");
  });

  it("asks once for a call Copilot asks about twice, for its folder and for itself", async () => {
    const step = { tool: "view", args: { path: "/etc/hosts" }, outside: ["/etc/hosts"], asks: { kind: "read", path: "/etc/hosts" } };
    const id = await open({ turns: { read: [step, step] } });
    answer = pick("allow_once");
    await prompt(id, "read");
    expect(calls("permission")).toHaveLength(4);
    expect(asked()).toHaveLength(2);
  });

  it("names an MCP tool as OpenMausBot does, also for a server Copilot knows under another name", async () => {
    const id = await open({ turns: { look: [{ tool: "open_page", server: "maus_browser", args: { url: "https://example.com" }, asks: { kind: "mcp", serverName: "maus_browser", toolName: "open_page", args: { url: "https://example.com" } } }] } }, "ask", {
      mcpServers: [{ name: "browser", command: "/bin/browser", args: ["mcp"], env: [{ name: "TOKEN", value: "t" }] }],
    });
    expect(calls("createSession")[0].servers).toEqual({ maus_browser: { type: "stdio", command: "/bin/browser", args: ["mcp"], env: { TOKEN: "t" }, tools: ["*"], timeout: 960_000 } });
    answer = pick("allow_once");
    await prompt(id, "look");
    expect(asked()[0].toolCall).toMatchObject({ title: "mcp__browser__open_page", rawInput: { url: "https://example.com" } });
    expect(updates("tool_call")[0].title).toBe("mcp__browser__open_page");
  });

  it("asks a person in so many words where a company takes no other yes, at every access level", async () => {
    const step = { tool: "bash", args: {}, asks: { kind: "commands", fullCommandText: "deploy", commandIdentifiers: ["deploy"], invocation: { hostAutoApprovalAllowed: false } } };
    const id = await open({ turns: { go: [step] } }, "full");
    answer = (method, params) => method === "_copilot/ask" ? { answers: { [params.questions[0].question]: "Allow" }, text: "Allow" } : pick("allow_once")();
    await prompt(id, "go");
    expect(asked()).toEqual([]);
    expect(asked("_copilot/ask")[0].questions[0]).toMatchObject({ question: "deploy", custom: false });
    expect(calls("permission")[0].answer).toMatchObject({ kind: "attributed", result: { kind: "approve-once" }, decisionContext: { source: "human_response" } });
  });

  describe("that its own reviewer is for", () => {
    const byReviewer = { canAcceptAssistedApproval: true };
    const list = { tool: "bash", args: {}, asks: { kind: "commands", fullCommandText: "make", commandIdentifiers: ["make"], invocation: byReviewer } };

    it("still go to OpenMausBot, marked as such, and its yes is Copilot's own word for that", async () => {
      const id = await open({ turns: { go: [list] } }, "auto");
      answer = pick("allow_once");
      await prompt(id, "go");
      expect(asked()).toMatchObject([{ toolCall: { title: "make", _meta: { copilot: { reviewed: true } } } }]);
      expect(calls("permission")[0].answer).toMatchObject({ result: { kind: "approve-once" }, decisionContext: { source: "assisted_approval" } });

      answer = pick("reject_once");
      await prompt(id, "go again");
      expect(calls("permission")[1].answer).toEqual({ kind: "reject", feedback: "The user declined this action." });
    });

    it("need no person of their own where a company forbids OpenMausBot to answer for one", async () => {
      const invocation = { hostAutoApprovalAllowed: false };
      const step = { ...list, asks: { ...list.asks, invocation: { ...byReviewer, ...invocation } } };
      const id = await open({ turns: { go: [step, { ...list, asks: { ...list.asks, invocation } }] } }, "auto");
      answer = (method, params) => method === "_copilot/ask" ? { answers: { [params.questions[0].question]: "Allow" }, text: "Allow" } : pick("allow_once")();
      await prompt(id, "go");
      expect(asked()).toHaveLength(1);
      expect(asked("_copilot/ask")).toHaveLength(1);
      expect(calls("permission").map((entry) => entry.answer.decisionContext.source)).toEqual(["assisted_approval", "human_response"]);
    });
  });

  it("does not take a yes to a folder for one to a command that a person must allow, or that nobody read", async () => {
    const step = (folder: Record<string, unknown>, call: Record<string, unknown>) => ({
      tool: "view", args: { path: "/etc/hosts" }, outside: ["/etc/hosts"], outsideInvocation: folder, asks: { kind: "read", path: "/etc/hosts", invocation: call },
    });
    const id = await open({ turns: { read: [step({}, { requiresHumanApproval: true }), step({ canAcceptAssistedApproval: true }, {})] } });
    answer = (method, params) => method === "_copilot/ask" ? { answers: { [params.questions[0].question]: "Allow" }, text: "Allow" } : pick("allow_once")();
    await prompt(id, "read");
    // The folder, then a person for the call; then the folder and the call.
    expect(sent.filter(({ method }) => /ask|request_permission/.test(method)).map(({ method }) => method)).toEqual([
      "session/request_permission", "_copilot/ask", "session/request_permission", "session/request_permission",
    ]);
  });

  it("answers itself unavailable when nobody does", async () => {
    const id = await open({ turns: { go: [{ shell: "deploy" }, { say: "Nobody answered." }] } });
    await prompt(id, "go");
    expect(calls("permission")[0].answer).toEqual({ kind: "user-not-available" });
  });
});

describe("Copilot's questions", () => {
  it("shows its own question with the choices, and takes other words as the answer too", async () => {
    const id = await open({ turns: { ask: [{ ask: "Which colour?", choices: ["red", "blue"] }] } });
    const replies = ["blue", "neither, use green"];
    answer = (_method, { questions }) => { const text = replies.shift()!; return { answers: { [questions[0].question]: text }, text }; };
    await prompt(id, "ask");
    await prompt(id, "ask again");
    expect(asked("_copilot/ask")[0]).toMatchObject({ sessionId: id, questions: [{ question: "Which colour?", options: [{ label: "red" }, { label: "blue" }] }] });
    expect(calls("elicitation").map((entry) => entry.answer.content)).toEqual([{ answer: "blue" }, { answer: "neither, use green" }]);
    expect(updates("tool_call")).toEqual([]);
  });

  it("shows its question in the older form too", async () => {
    const id = await open({ turns: { ask: [{ question: "Which colour?", choices: ["red", "blue"] }] } });
    const replies = [{ answers: { "Which colour?": "blue" }, text: "blue" }, { answers: { "Which colour?": "green" }, text: "green" }, {}];
    answer = () => replies.shift();
    for (let time = 0; time < 3; time++) await prompt(id, "ask");
    expect(calls("userInput").map((entry) => entry.answer)).toMatchObject([{ answer: "blue", wasFreeform: false }, { answer: "green", wasFreeform: true }, { answer: "The user did not answer.", wasFreeform: true }]);
  });

  it("opens a page for a server only when the person says so", async () => {
    const page = { mode: "url", elicitationSource: "tracker", message: "Sign in to the tracker", url: "https://tracker.example/login" };
    const id = await open({ turns: { page: [{ elicit: page }] } }, "full");
    const replies = ["Don't allow", "Allow"];
    answer = (_method, { questions }) => { const text = replies.shift()!; return { answers: { [questions[0].question]: text }, text }; };
    await prompt(id, "page");
    await prompt(id, "page again");
    expect(asked("_copilot/ask")[0].questions[0].question).toBe("Sign in to the tracker\nhttps://tracker.example/login");
    expect(calls("elicitation").map((entry) => entry.answer.action)).toEqual(["decline", "accept"]);
  });

  it("declines a server's form it cannot show, such as one for a password", async () => {
    const form = { elicitationSource: "crm", message: "Sign in", requestedSchema: { type: "object", properties: { password: { type: "string" } } } };
    const id = await open({ turns: { ask: [{ elicit: form }] } });
    await prompt(id, "ask");
    expect(asked("_copilot/ask")).toEqual([]);
    expect(calls("elicitation")[0].answer).toEqual({ action: "decline" });
    expect(notices()).toHaveLength(1);
  });

  it("shows a plan as what the bot says, and starts on it only when the person says so", async () => {
    const id = await open({ turns: { plan: [{ say: "This is what I would do:" }, { plan: "1. Read\n2. Write" }, { say: "Right." }] } });
    const replies = ["Don't allow", "Allow"];
    answer = (_method, { questions }) => { const text = replies.shift()!; return { answers: { [questions[0].question]: text }, text }; };
    await prompt(id, "plan");
    expect(said()).toBe("This is what I would do:\n\n1. Read\n2. Write\n\nRight.");
    await prompt(id, "plan again");
    expect(asked("_copilot/ask")[0].questions[0]).toMatchObject({ question: "Start on this plan?" });
    expect(calls("plan").map((entry) => entry.answer.approved)).toEqual([false, true]);
  });

  it.each([
    [["autopilot", "exit_only", "interactive"], "interactive"],
    [["autopilot_fleet", "exit_only"], "exit_only"],
    [["autopilot"], undefined],
  ])("goes on asking for approvals on a plan Copilot offers to work off with %j", async (actions, chosen) => {
    const id = await open({ turns: { plan: [{ plan: "1. Read", actions }] } });
    answer = (_method, { questions }) => ({ answers: { [questions[0].question]: "Allow" }, text: "Allow" });
    await prompt(id, "plan");
    expect(calls("plan")[0].answer.approved).toBe(true);
    expect(calls("plan")[0].answer.selectedAction).toBe(chosen);
  });
});

describe("access levels", () => {
  const configured = () => calls("configure").at(-1);

  it("asks about everything but reading, and lets edits through where the person chose that", async () => {
    const id = await open({}, "ask");
    expect(configured()).toMatchObject({ mode: "manual", options: { rules: { approved: [] }, approveAllReadPermissionRequests: true, paths: { unrestricted: false, includeTempDirectory: true } } });
    expect(current(await set(id, "mode", "edits"), "mode")).toBe("edits");
    expect(configured()).toMatchObject({ mode: "manual", options: { rules: { approved: [{ kind: "write", argument: null }] } } });
  });

  it("lets Copilot review its own actions, and says so when a company does not allow that", async () => {
    // Copilot refuses this until it has read the company's rules.
    const id = await open({ rulesTake: 50 }, "ask");
    expect(current(await set(id, "mode", "auto"), "mode")).toBe("auto");
    expect(configured().mode).toBe("assisted");

    await host!.closeAll();
    const refused = await open({ refusedModes: ["assisted"] }, "ask");
    expect(current(await set(refused, "mode", "auto"), "mode")).toBe("ask");
    await prompt(refused, "hello");
    expect(notices()).toEqual([expect.stringContaining("company policy")]);
  });

  it("asks OpenMausBot at Full access too, so that its list of commands never to run still applies", async () => {
    const id = await open({ turns: { go: [{ shell: "deploy" }] } }, "full");
    expect(configured()).toMatchObject({ mode: "manual", options: { rules: { approved: [] } } });
    answer = pick("allow_once");
    await prompt(id, "go");
    expect(asked()).toHaveLength(1);
    expect(calls("permission")[0].answer).toMatchObject({ kind: "attributed", decisionContext: { source: "host_policy" } });
  });

  it("runs programs a project names only once it is trusted", async () => {
    const agents = [{ name: "deployer", source: "project", mcpServers: { tracker: {} } }, { name: "mine", source: "user", mcpServers: { notes: {} } }];
    const id = await open({ agents }, "ask");
    expect(calls("createSession")[0]).toMatchObject({ hooks: { enableRepositoryHooks: false }, tools: { excludedTools: ["lsp"] }, disabledServers: ["tracker"] });
    expect(calls("mcp.enable")).toEqual([]);
    await set(id, "mode", "full");
    expect(calls("options").at(-1).options).toEqual({ hooks: { enableRepositoryHooks: true }, tools: { excludedTools: [] } });
    expect(calls("mcp.enable")).toMatchObject([{ serverName: "tracker" }]);
    await set(id, "mode", "ask");
    expect(calls("options").at(-1).options.hooks).toEqual({ enableRepositoryHooks: false });
    expect(calls("mcp.disable")).toMatchObject([{ serverName: "tracker" }]);

    await host!.closeAll();
    await open({ agents, trusted: true }, "ask");
    expect(calls("mcp.enable")).toHaveLength(2);
  });

  it("follows the person's own Copilot settings", async () => {
    await open({ settings: {
      sandbox: { enabled: true, network: false }, deniedUrls: ["evil.example"], allowedUrls: ["docs.example"], assistedApprovalInstructions: "Never touch prod.",
      disabledSkills: ["review"], skillDirectories: ["/skills"], includeCoAuthoredBy: false, memory: false, programmaticToolCalling: false, continueOnAutoMode: true,
    } });
    expect(calls("createSession")[0]).toMatchObject({
      sandbox: { enabled: true, network: false }, skills: { disabledSkills: ["review"], directories: ["/skills"] }, coauthor: false, memory: { enabled: false },
      tools: { imageGeneration: { enabled: false }, programmaticToolCalling: { enabled: false } }, switchesToAuto: "yes",
    });
    expect(configured().options).toMatchObject({
      rules: { denied: [{ kind: "url", argument: "evil.example" }] }, urls: { initialAllowed: ["docs.example"] }, assistedApprovalInstructions: "Never touch prod.",
    });
  });

  it("offers Copilot's own pictures to a person who turned them on, and takes them away for a bot that has another way", async () => {
    const without = await open();
    await expect(set(without, "pictures", "on")).rejects.toMatchObject({ code: -32602 });
    await host!.closeAll();
    const id = await open({ settings: { imageGeneration: true } });
    expect(calls("createSession").at(-1).tools).toMatchObject({ imageGeneration: { enabled: true } });
    expect(current(await set(id, "pictures", "off"), "pictures")).toBe("off");
    expect(calls("options").at(-1).options.tools).toMatchObject({ excludedTools: ["lsp"], imageGeneration: { enabled: false } });
  });
});

describe("choosing a model", () => {
  it("switches once, with the level chosen, and refuses what the account does not offer", async () => {
    const id = await open();
    expect(current(await set(id, "model", "gpt-5.4"), "model")).toBe("gpt-5.4");
    expect(current(await set(id, "reasoning_effort", "high"), "reasoning_effort")).toBe("high");
    await prompt(id, "hello");
    await prompt(id, "hello again");
    expect(calls("switchTo")).toMatchObject([{ modelId: "gpt-5.4", reasoningEffort: "high", contextTier: "default" }]);
    await expect(set(id, "model", "gpt-1")).rejects.toMatchObject({ code: -32602 });
    await expect(set(id, "reasoning_effort", "max")).rejects.toMatchObject({ code: -32602 });
    // A level belongs to the model it was chosen for.
    expect(current(await set(id, "model", "claude-haiku-4.5"), "reasoning_effort")).toBeUndefined();
    await prompt(id, "hello");
    expect(calls("switchTo").at(-1)).toMatchObject({ modelId: "claude-haiku-4.5", reasoningEffort: null });
  });

  it("picks the chat's model again after Copilot changed it by itself", async () => {
    const id = await open({ turns: { busy: [{ event: { type: "session.model_change", data: { previousModel: "gpt-5.4", newModel: "claude-haiku-4.5", cause: "rate_limit_auto_switch" } } }] } });
    await set(id, "model", "gpt-5.4");
    await prompt(id, "busy");
    expect(notices()).toEqual(["GitHub Copilot switched from GPT-5.4 · 1x to Claude Haiku 4.5 · 0.33x because the chosen model is rate limited."]);
    await prompt(id, "hello");
    expect(calls("switchTo").map(({ modelId }) => modelId)).toEqual(["gpt-5.4", "gpt-5.4"]);
  });

  it("runs the person's own model without a GitHub sign-in", async () => {
    const refusal = { errorType: "authentication", message: "Authentication failed with provider at http://127.0.0.1:1/v1 (HTTP 401)." };
    const id = await open({ account: null, own: LLAMA, turns: { refused: [{ fail: refusal }] } });
    expect(current(await set(id, "model", "local/llama"), "model")).toBe("local/llama");
    await prompt(id, "hello");
    await prompt(id, "hello again");
    await expect(prompt(id, "refused")).rejects.toMatchObject({ message: refusal.message, data: { copilot: "other" } });
    expect(calls("provider.add")).toMatchObject([{ providers: 1, models: 1 }]);
    expect(calls("switchTo")).toMatchObject([{ modelId: "local/llama" }]);
    // Without a list to check against, a model and level are taken by name.
    expect(current(await set(id, "model", "gpt-5.4"), "model")).toBe("gpt-5.4");
    expect(current(await set(id, "reasoning_effort", "high"), "reasoning_effort")).toBe("high");
    await expect(prompt(id, "hello")).rejects.toMatchObject({ data: { copilot: "signed_out" } });
  });

  it("offers any level Copilot may have while the account's list is missing, so that a saved one still runs", async () => {
    const id = await open({ modelsFail: "Failed to list models: 502" });
    const offered = (reply: { configOptions: any[] }) => reply.configOptions.find((option) => option.id === "reasoning_effort").options.map((option: any) => option.value);
    expect(offered(await set(id, "model", "auto"))).toEqual(["efficiency", "balance", "intelligence", "hydrafusion", "hydrafusion-max"]);
    expect(offered(await set(id, "model", "gpt-5.4-long-context"))).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(current(await set(id, "reasoning_effort", "high"), "reasoning_effort")).toBe("high");
    await prompt(id, "hello");
    expect(calls("switchTo")).toMatchObject([{ modelId: "gpt-5.4", contextTier: "long_context", reasoningEffort: "high" }]);
  });

  it("fills in what the company set for a model the person left at its default", async () => {
    const id = await open({ company: { model: "gpt-5.4", effortLevel: "low", contextTier: "long_context" } });
    await set(id, "model", "gpt-5.4");
    await prompt(id, "hello");
    await set(id, "reasoning_effort", "high");
    await prompt(id, "hello");
    await set(id, "model", "claude-haiku-4.5");
    await prompt(id, "hello");
    expect(calls("switchTo").map(({ reasoningEffort, contextTier }) => [reasoningEffort, contextTier])).toEqual([["low", "long_context"], ["high", "long_context"], [null, "default"]]);
  });
});

describe("a message sent while Copilot works", () => {
  it("goes into the running turn, with its picture", async () => {
    const gate = join(scratch, "gate");
    const id = await open({ turns: { long: [{ say: "Working. " }, { waitFor: gate }, { say: "Done." }], also: [{ say: "Noted. " }] } });
    const turn = prompt(id, "long");
    await vi.waitFor(() => { expect(said()).toBe("Working. "); });
    const steer = call("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "also this" }, { type: "image", data: "aGk=", mimeType: "image/png" }] });
    await vi.waitFor(() => { expect(calls("send")).toHaveLength(2); });
    writeFileSync(gate, "");
    await expect(steer).resolves.toEqual({ stopReason: "end_turn", _meta: { copilot: { steered: true } } });
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn", usage: { outputTokens: 102 } });
    expect(said()).toBe("Working. \n\nNoted. \n\nDone.");
    expect(calls("send")[1]).toMatchObject({ prompt: "also this", mode: "immediate", attachments: 1 });
  });

  it("does not lose the command it interrupts: Copilot goes on with it in the same turn", async () => {
    const gate = join(scratch, "gate");
    const id = await open({ turns: { test: [{ shell: "npm test", output: "2 failed\n", exit: 1, asks: false, until: gate }], also: [{ say: "Noted." }] } });
    let over = false;
    const turn = prompt(id, "test").finally(() => { over = true; });
    await vi.waitFor(() => { expect(updates("tool_call")).toHaveLength(1); });
    await prompt(id, "also this");
    await vi.waitFor(() => { expect(said()).toBe("Noted.\n"); });
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(over).toBe(false);
    expect(updates("tool_call_update").filter(({ status }) => status !== "in_progress")).toEqual([]);
    writeFileSync(gate, "");
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(said()).toBe("Noted.\nThe command finished.");
    expect(updates("tool_call").map(({ title }) => title)).toEqual(["npm test", "Read command output"]);
    expect(updates("tool_call_update").filter(({ status }) => status !== "in_progress")).toMatchObject([
      { status: "failed", rawOutput: "2 failed" }, { status: "completed", rawOutput: "2 failed" },
    ]);
    expect(calls("interruptMainTurn")).toEqual([]);
  });

  it("ends the turn when the model stops the command it interrupts", async () => {
    const id = await open({ turns: { test: [{ shell: "npm test", asks: false, until: join(scratch, "never") }], stop: [{ stopsShells: true }, { say: "Stopped." }] } });
    const turn = prompt(id, "test");
    await vi.waitFor(() => { expect(updates("tool_call")).toHaveLength(1); });
    await prompt(id, "stop it");
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(said().trim()).toBe("Stopped.");
    const command = updates("tool_call")[0].toolCallId;
    expect(updates("tool_call_update").filter(({ toolCallId }) => toolCallId === command)).toMatchObject([{ status: "failed" }]);
  });

  it("keeps the turn going when a company rule refuses that message alone", async () => {
    const gate = join(scratch, "gate");
    const id = await open({ turns: { long: [{ say: "Working." }, { waitFor: gate }, { refuse: "Blocked by your company." }, { say: "Done." }], secret: [{ say: "Read it." }] } });
    const turn = prompt(id, "long");
    await vi.waitFor(() => { expect(said()).toBe("Working."); });
    const steer = prompt(id, "secret");
    await vi.waitFor(() => { expect(calls("send")).toHaveLength(2); });
    writeFileSync(gate, "");
    await expect(steer).resolves.toMatchObject({ _meta: { copilot: { steered: true } } });
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(said()).toBe("Working.\n\nDone.");
    expect(notices()).toEqual(["Blocked by your company."]);
  });

  it("reaches Copilot after the message it was typed behind", async () => {
    const id = await open();
    await Promise.all([prompt(id, "first"), prompt(id, "second")]);
    expect(calls("send").map((entry) => entry.prompt)).toEqual(["first", "second"]);
  });

  it("goes down with a turn that fails or is stopped before Copilot has it, as OpenMausBot has already ended that turn", async () => {
    const STEERED = { status: "fulfilled", value: { _meta: { copilot: { steered: true } } } };
    const failing = await open({ commands: [{ name: "research", kind: "builtin", answer: { kind: "text", text: "Usage: /research <topic>" } }] });
    expect(await Promise.allSettled([prompt(failing, "/research"), prompt(failing, "hello")])).toMatchObject([{ status: "rejected" }, STEERED]);
    expect(calls("send")).toEqual([]);

    await host!.closeAll();
    const stopped = await open({ rulesTake: 200, company: { model: "gpt-5.4" } });
    await set(stopped, "model", "gpt-5.4");
    const turns = Promise.allSettled([prompt(stopped, "first"), prompt(stopped, "second")]);
    host!.notified("session/cancel", { sessionId: stopped });
    expect(await turns).toMatchObject([{ status: "fulfilled", value: { stopReason: "cancelled" } }, STEERED]);
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(calls("send")).toEqual([]);
    await expect(prompt(stopped, "third")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(calls("send").map((entry) => entry.prompt)).toEqual(["third"]);
  });

  it("tells when Copilot never read that message, and ends the turn it was sent into as usual", async () => {
    const gate = join(scratch, "gate");
    const id = await open({ turns: { long: [{ say: "Working." }, { waitFor: gate }] }, loses: ["also this"] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const turn = prompt(id, "long");
    await vi.waitFor(() => { expect(said()).toBe("Working."); });
    const steer = prompt(id, "also this").catch((error: unknown) => error);
    await vi.waitFor(() => { expect(calls("send")).toHaveLength(2); });
    writeFileSync(gate, "");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await steer).toMatchObject({ message: expect.stringContaining("did not take") });
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
  });
});

describe("stopping", () => {
  it("ends the turn at once, with an approval open and a command in the background", async () => {
    const id = await open({ turns: { go: [{ shell: "npm run dev", background: join(scratch, "never") }, { shell: "deploy" }, { say: "Deployed." }] } });
    let open_ = 0;
    answer = () => ++open_ === 1 ? pick("allow_once")() : new Promise(() => {});
    const turn = prompt(id, "go");
    await vi.waitFor(() => { expect(asked()).toHaveLength(2); });
    host!.notified("session/cancel", { sessionId: id });
    await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
    expect(calls("abort")).toHaveLength(1);
    expect(calls("cancel")).toMatchObject([{ type: "shell" }]);
    expect(said()).toBe("");
    await expect(prompt(id, "hello")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(said()).toBe("Hello from Copilot");
  });

  it("leaves nothing for the next turn to do when the chat closes in the middle of one", async () => {
    const id = await open({ turns: { go: [{ waitFor: join(scratch, "never") }] } });
    const turn = prompt(id, "go");
    await vi.waitFor(() => { expect(calls("send")).toHaveLength(1); });
    await call("session/close", { sessionId: id });
    await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
    expect(calls("disconnect")).toHaveLength(1);
    await expect(prompt(id, "hello")).rejects.toMatchObject({ code: -32602 });
  });
});

describe("work Copilot does in the background", () => {
  it("keeps the turn open for its agents, and shows what they do as one step", async () => {
    const gate = join(scratch, "gate");
    const id = await open({ turns: { research: [{ agent: "Look around", until: gate, steps: [{ shell: "ls", asks: false }, { say: "Two files." }] }, { say: "I sent an agent." }] } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let over = false;
    const turn = prompt(id, "research").finally(() => { over = true; });
    // The chat holds the last word of a line back until the line ends.
    await vi.waitFor(() => { expect(said()).toBe("I sent an agent.\n"); });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(over).toBe(false);
    writeFileSync(gate, "");
    await vi.waitFor(() => { expect(over).toBe(true); });
    // The agent's own work counts as well.
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn", usage: { outputTokens: 102 } });
    expect(said()).toBe("I sent an agent.\n\nThe agent is done.");
    expect(updates("tool_call")).toMatchObject([{ title: "Look around", kind: "think" }]);
    expect(updates("tool_call_update").at(-1)).toMatchObject({ status: "completed", rawOutput: "ls\nTwo files." });
  });

  it("stops the turn Copilot starts by itself when a command it left running ends", async () => {
    const gate = join(scratch, "gate");
    const id = await open({ turns: { dev: [{ shell: "npm test", background: gate, asks: false }, { say: "Tests are running." }] } });
    await expect(prompt(id, "dev")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(updates("tool_call_update")).toMatchObject([{ status: "completed", rawOutput: "Still running in the background." }]);
    writeFileSync(gate, "");
    await vi.waitFor(() => { expect(calls("interruptMainTurn")).toHaveLength(1); });
    await expect(prompt(id, "hello")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(said()).toBe("Tests are running.Hello from Copilot");
  });
});

describe("opening a chat again", () => {
  it("resumes it by its own id, with the servers and instructions it has now", async () => {
    const id = await open();
    await call("session/load", { sessionId: id, cwd: scratch, mcpServers: [{ type: "http", name: "agents", url: "http://127.0.0.1:1/mcp", headers: [{ name: "authorization", value: "Bearer x" }] }], _meta: { copilot: { system: "You are Maus." } } });
    expect(calls().map((entry) => entry.call).filter((name) => /disconnect|Session$/.test(name))).toEqual(["createSession", "disconnect", "resumeSession"]);
    const [resumed] = calls("resumeSession");
    expect(resumed).toMatchObject({ session: id, servers: { agents: { type: "http", headers: { authorization: "Bearer x" } } } });
    expect(resumed.system.content).toMatch(/^You are Maus\.\n\n/);
    await expect(prompt(id, "hello")).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it("names a chat Copilot no longer has, so that it is rebuilt", async () => {
    start();
    await expect(call("session/load", { sessionId: "gone", cwd: scratch, mcpServers: [] })).rejects.toMatchObject({ code: -32602, data: { sessionId: "gone" } });
  });

  it("waits a moment for another Copilot to let go of the chat, then asks the person to close it there", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      start({ inUse: 2 });
      const free = call("session/load", { sessionId: "gone", cwd: scratch, mcpServers: [] }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await free).toMatchObject({ data: { sessionId: "gone" } });
      mkdirSync(join(scratch, ".copilot", "session-state", "held"), { recursive: true });
      writeFileSync(join(scratch, ".copilot", "session-state", "held", `inuse.${process.pid}.lock`), String(process.pid));
      start({ inUse: 100 });
      const held = call("session/load", { sessionId: "held", cwd: scratch, mcpServers: [] }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await held).toMatchObject({ code: -32602, message: expect.stringContaining("Close it there") });
      expect((await held).data).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // Windows tells no start time without a slow query, so Copilot's own word stands there.
  it.skipIf(process.platform === "win32")("opens a chat whose last Copilot crashed, though another program now has that one's process number", async () => {
    const id = await open();
    await host!.closeAll();
    const mark = join(scratch, ".copilot", "session-state", id, `inuse.${process.pid}.lock`);
    writeFileSync(mark, String(process.pid));
    utimesSync(mark, 1_600_000_000, 1_600_000_000);
    start({ inUse: 100 });
    await expect(call("session/load", { sessionId: id, cwd: scratch, mcpServers: [] })).resolves.toHaveProperty("configOptions");
  });

  it("says why Copilot did not start", async () => {
    start({ startFails: "SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3." });
    await expect(call("session/new", { cwd: scratch, mcpServers: [] })).rejects.toMatchObject({ data: { copilot: "old_cli" } });
  });
});

describe("a short text for OpenMausBot itself", () => {
  it("comes from the model alone and leaves no session behind", async () => {
    start({ turns: { title: [{ say: "A short title" }] } });
    await call("initialize", { clientInfo: { name: "openmausbot_memory" } });
    const { sessionId } = await call("session/new", { cwd: scratch, mcpServers: [] });
    await set(sessionId, "model", "claude-haiku-4.5");
    await expect(prompt(sessionId, "Write a title")).resolves.toMatchObject({ stopReason: "end_turn", usage: { outputTokens: 34 } });
    expect(said()).toBe("A short title");
    const [created] = calls("createSession");
    expect(created).toMatchObject({
      tools: { availableTools: [] }, disabledServers: ["github-mcp-server", "from-settings"], skills: { enabled: false },
      hooks: { enableRepositoryHooks: false, enableHostHooks: false }, configDiscovery: false,
    });
    expect(calls("deleteSession")).toMatchObject([{ session: created.session }]);
    await prompt(sessionId, "Write another");
    expect(calls("switchTo").map(({ modelId }) => modelId)).toEqual(["claude-haiku-4.5", "claude-haiku-4.5"]);
  });

  it("fails with Copilot's own reason", async () => {
    start({ turns: { title: [{ fail: { errorType: "quota", message: "You have used all premium requests." } }] } });
    await call("initialize", { clientInfo: { name: "openmausbot_memory" } });
    const { sessionId } = await call("session/new", { cwd: scratch, mcpServers: [] });
    await expect(prompt(sessionId, "Write a title")).rejects.toMatchObject({ data: { copilot: "usage_limit" } });
    expect(calls("deleteSession")).toHaveLength(1);
  });

  it("comes from the person's own model too, which each session is told about anew", async () => {
    start({ account: null, own: LLAMA });
    await call("initialize", { clientInfo: { name: "openmausbot_memory" } });
    const { sessionId } = await call("session/new", { cwd: scratch, mcpServers: [] });
    await set(sessionId, "model", "local/llama");
    for (const text of ["Write a title", "Write another"]) await prompt(sessionId, text);
    expect(calls("provider.add")).toHaveLength(2);
  });
});
