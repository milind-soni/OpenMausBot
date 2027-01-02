// Codex turns on the fake CLI, part 3; the fixture is server/testing/codex-driver-turns.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type AddressInfo } from "node:net";
import { createServer } from "node:http";
import { join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DATA_DIR, NATIVE_DIR } from "../config.ts";
import { directStart } from "../mcp-inline-start.ts";
import { flushNativeLog } from "./native.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";
import { publishedMessages, replyProblems } from "../harness/text-items.testkit.ts";
import { caseTokens, LIVE_REPLY_CASES, liveReplyScripts } from "../testing/live-reply-cases.ts";
import { rebuiltSessionNotice } from "../resume-recovery.ts";
import { OWN_MCP_HTTP_ENV } from "./own-mcp-http.ts";
import { ownMcpHttpRoutes } from "../routes/own-mcp-http.ts";
import { json as sendJson, readBody } from "../harness/http.ts";
import { type RequestAuth } from "../request-auth.ts";
import * as procs from "../procs.ts";
import { codexSandboxSuffix, launchSettings, useCodexTurns } from "../testing/codex-driver-turns.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));
describe("CodexDriver turns (fake app-server)", () => {
  const fx = useCodexTurns();

  describe("on a ChatGPT plan, which has no tool_search", () => {
    const whop = { type: "http" as const, url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer tok-whop" } };
    const plan = () => {
      vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
      vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] });
    };

    it("uses a task-scoped command for a supported Codex and excludes its capability from tools", async () => {
      process.env.FAKE_CODEX_VERSION = "codex-cli 0.165.0";
      plan();
      await fx.create({ authMode: "chatgpt-plan" });
      const dump = join(fx.scratch, "plan-command.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await fx.instance.adapter.sendTurn({ threadId: "plan-command", text: "go", model: "gpt-6.1-sol" });
      expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv.join(" ")).toContain("model_providers.openai_chatgpt_plan.auth.command=");
      expect(seen.argv.join(" ")).not.toContain("model_providers.openai_chatgpt_plan.env_key=");
      expect(seen.env.OPENMAUSBOT_CHATGPT_TOKEN).toBeUndefined();
      const thread = seen.calls.find((call: { method: string }) => call.method === "thread/start");
      expect(thread.params.config["shell_environment_policy.exclude"]).toEqual(expect.arrayContaining(["OMB_CODEX_AUTH_SECRET", "OMB_CODEX_AUTH_SOCKET"]));
    });

    it("gives the bot box the token socket, since the box's /tmp is its own", async () => {
      process.env.FAKE_CODEX_VERSION = "codex-cli 0.165.0";
      plan();
      await fx.create({ authMode: "chatgpt-plan" });
      const realSpawnCli = procs.spawnCli;
      const spawns: Parameters<typeof procs.spawnCli>[] = [];
      const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((...args: Parameters<typeof procs.spawnCli>) => {
        spawns.push(args);
        return realSpawnCli(...args);
      });
      try {
        await fx.instance.adapter.sendTurn({ threadId: "plan-box", text: "go", model: "gpt-6.1-sol" });
        expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.threadId === "plan-box")).toMatchObject({ ok: true });
        const appServer = spawns.find(([, args]) => args.includes("app-server"))?.[2];
        expect(appServer?.env?.OMB_CODEX_AUTH_SOCKET).toBeTruthy();
        expect(appServer?.box).toEqual({ engine: "codex", rw: [appServer!.env!.OMB_CODEX_AUTH_SOCKET] });
      } finally {
        spawnSpy.mockRestore();
      }
    });

    it.each(["new login", "sign out"])("revokes a running task's token capability on %s", async (action) => {
      process.env.FAKE_CODEX_VERSION = "codex-cli 0.165.0";
      plan();
      vi.spyOn(ChatGptPlanAuthController.prototype, "start").mockRejectedValue(new Error("synthetic login"));
      vi.spyOn(ChatGptPlanAuthController.prototype, "signOut").mockResolvedValue();
      const dump = join(fx.scratch, "plan-revocation.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await fx.create({ authMode: "chatgpt-plan", mode: "approval" });
      await fx.instance.adapter.sendTurn({ threadId: "plan-revocation", text: "go", model: "gpt-6.1-sol" });
      await fx.recorder.until(event => event.type === "request.opened");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const getToken = () => new Promise<string>((resolve) => {
        const socket = createConnection(seen.env.OMB_CODEX_AUTH_SOCKET);
        let data = "";
        socket.on("connect", () => socket.write(`${seen.env.OMB_CODEX_AUTH_SECRET}\n`));
        socket.on("data", chunk => { data += chunk.toString(); });
        socket.on("error", () => resolve(""));
        socket.on("close", () => resolve(data));
      });
      expect(await getToken()).toBe("synthetic-plan-token");
      if (action === "new login") await expect(fx.instance.startAuthentication!()).rejects.toThrow("synthetic login");
      else await fx.instance.signOut!();
      expect(await getToken()).toBe("");
    });

    it("searches each server past the core through the remote proxy or a gate, its settings kept from the shell", async () => {
      plan();
      await fx.create({ authMode: "chatgpt-plan" });
      const dump = join(fx.scratch, "plan-directory.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-directory", text: "go", model: "gpt-6.1-sol", integrations: { custom: {
        whop, legacy: { type: "sse", url: "https://old.example/sse", headers: {} }, notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: {} },
      } } });
      await fx.recorder.until((event) => event.type === "turn.completed");
      expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const argv = launchSettings(seen).join(" ");
      const envVars = (mount: string) => JSON.parse(launchSettings(seen).find((arg: string) => arg.startsWith(`mcp_servers.${mount}.env_vars=`))!.split("=").slice(1).join("="));
      expect(envVars("whop")).toEqual(expect.arrayContaining(["ELECTRON_RUN_AS_NODE", fx.record("whop")]));
      expect(argv).toContain("mcp-remote-proxy");
      expect(argv).not.toContain("mcp_servers.whop.url");
      expect(argv).not.toContain("tok-whop");
      const settings = JSON.parse(seen.env[fx.record("whop")]);
      expect(JSON.parse(settings.OMB_REMOTE_MCP_SERVER)).toEqual(whop);
      expect(JSON.parse(settings.OMB_REMOTE_MCP_DIRECTORY)).toEqual({ name: "whop" });
      expect(envVars("legacy")).toEqual(expect.arrayContaining(["ELECTRON_RUN_AS_NODE", fx.record("legacy")]));
      expect(launchSettings(seen)).not.toContain('mcp_servers.notes.command="npx"');
      const gate = JSON.parse(seen.env[envVars("notes").find((name: string) => name.startsWith("OMB_GATE_CONFIG_"))]);
      expect(gate).toMatchObject({ OMB_GATE_NAME: "notes", OMB_GATE_SEARCH: "auto" });
      expect(JSON.parse(gate.OMB_GATE_UPSTREAM)).toMatchObject({ command: "npx", args: ["-y", "@x/notes-mcp"] });
      expect(seen.argv).toContain("features.shell_snapshot=false");
      const thread = seen.calls.find((call: { method: string }) => call.method === "thread/start");
      expect(thread.params.config["shell_environment_policy.exclude"]).toEqual(["OPENMAUSBOT_CHATGPT_TOKEN", "OMB_GATE_CONFIG_*", "OMB_REMOTE_MCP_CONFIG_*", "ELECTRON_RUN_AS_NODE"]);
      expect(argv).not.toContain("mcp_servers.whop.default_tools_approval_mode");
    });

    it("hides a model ChatGPT refuses for this account and runs later turns on the account's next model", async () => {
      plan();
      vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }, { id: "gpt-fixture", label: "Fixture" }] });
      let refused: string[] = [];
      vi.spyOn(ChatGptPlanAuthController.prototype, "refusedModels").mockImplementation(() => refused);
      const refuse = vi.spyOn(ChatGptPlanAuthController.prototype, "refuseModel").mockImplementation(async (slug) => { refused = [...refused, slug]; });
      await fx.create({ mode: "plan-model-refused", authMode: "chatgpt-plan" });
      const first = await fx.instance.adapter.sendTurn({ threadId: "t-plan-refused", text: "go", model: "gpt-6.1-sol" });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
      const errors = fx.recorder.events.filter((event) => event.type === "runtime.error" && event.turnId === first.turnId);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        message: "This model isn't available on your ChatGPT plan, so it's now hidden from this account's model list. Pick another model.",
        text: { key: "chat.notice.codexModelUnavailable" },
      });
      expect(refuse).toHaveBeenCalledExactlyOnceWith("gpt-6.1-sol");
      const dump = join(fx.scratch, "plan-refused.json");
      process.env.FAKE_CODEX_DUMP = dump;
      const next = await fx.instance.adapter.sendTurn({ threadId: "t-plan-refused-next", text: "go", model: "gpt-6.1-sol" });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === next.turnId);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.calls.find((call: { method: string }) => call.method === "thread/start").params.model).toBe("gpt-fixture");
    });

    it("takes the refused model off the menu at once, even when it was the account's only model", async () => {
      plan();
      let refused: string[] = [];
      vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockImplementation(async () => {
        const options = [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }].filter((option) => !refused.includes(option.id));
        return { default: options[0]?.id ?? "", options };
      });
      vi.spyOn(ChatGptPlanAuthController.prototype, "refusedModels").mockImplementation(() => refused);
      vi.spyOn(ChatGptPlanAuthController.prototype, "refuseModel").mockImplementation(async (slug) => { refused = [...refused, slug]; });
      await fx.create({ mode: "plan-model-refused", authMode: "chatgpt-plan" });
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-plan-only-refused", text: "go", model: "gpt-6.1-sol" });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(fx.instance.models).toEqual({ default: "", options: [] });
    });

    it("never hides a model for a ChatGPT plan error that isn't ChatGPT refusing that model", async () => {
      plan();
      const refuse = vi.spyOn(ChatGptPlanAuthController.prototype, "refuseModel").mockResolvedValue();
      await fx.create({ mode: "usage-limit", authMode: "chatgpt-plan" });
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-plan-limit", text: "go", model: "gpt-6.1-sol" });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(fx.recorder.events.some((event) => event.type === "runtime.error" && event.turnId === turnId)).toBe(true);
      expect(refuse).not.toHaveBeenCalled();
    });

    it("rebuilds a ChatGPT plan thread whose saved session holds audio the plan refuses, once, from the chat", async () => {
      plan();
      await fx.create({ mode: "plan-unsupported-input", authMode: "chatgpt-plan" });
      const dump = join(fx.scratch, "plan-unsupported-input.json");
      process.env.FAKE_CODEX_DUMP = dump;
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      const recoveryText = "History\nUser: check the voice\nUser: go on";
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-plan-audio", text: "go on", resumeCursor: "audio-thread", recoveryText, model: "gpt-6.1-sol" });
      await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: true });
      const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
      expect(calls.map((call: { method: string }) => call.method)).not.toContain("thread/resume");
      expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: recoveryText }]);
      expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toMatchObject([{ reason: "unsupported_input" }]);
      expect(fx.recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId)).toEqual([]);
      expect(fx.recorder.events.filter((e) => e.type === "session.started").at(-1)).toMatchObject({ sessionId: "codex-thread-1", rebuilt: true });
      expect(fx.recorder.events.filter((e) => e.type === "runtime.notice")).toEqual([expect.objectContaining({ message: rebuiltSessionNotice("Codex") })]);
    });

    it("leaves the same refusal a plain failure off a ChatGPT plan, keeping the saved session", async () => {
      await fx.create({ mode: "plan-unsupported-input" });
      const dump = join(fx.scratch, "unsupported-input-own.json");
      process.env.FAKE_CODEX_DUMP = dump;
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-own-audio", text: "go on", resumeCursor: "audio-thread", recoveryText: "History\nUser: go on" });
      await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: false });
      expect(JSON.parse(readFileSync(dump, "utf8")).calls.map((call: { method: string }) => call.method)).toContain("thread/resume");
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(fx.recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId)).toHaveLength(1);
    });

    it("passes the person's proxy settings to the proxy, which Codex would otherwise drop", async () => {
      plan();
      await fx.create({ authMode: "chatgpt-plan", environment: { HTTPS_PROXY: "http://proxy.example.test:3128", NODE_EXTRA_CA_CERTS: "/etc/corp-ca.pem" } });
      const dump = join(fx.scratch, "plan-proxy-env.json");
      process.env.FAKE_CODEX_DUMP = dump;
      const plain = { ...whop, url: "http://plain.example.test/mcp" };
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-proxy-env", text: "go", model: "gpt-6.1-sol", integrations: { custom: { whop, plain } } });
      await fx.recorder.until((event) => event.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const envVars = JSON.parse(launchSettings(seen).find((arg: string) => arg.startsWith("mcp_servers.whop.env_vars="))!.split("=").slice(1).join("="));
      expect(envVars).toEqual(expect.arrayContaining(["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS"]));
      expect(envVars).not.toContain("NODE_USE_ENV_PROXY");
      expect(launchSettings(seen)).toContain('mcp_servers.whop.env={ "NODE_USE_ENV_PROXY" = "1", "NO_PROXY" = "localhost,127.0.0.1,::1,[::1]", "no_proxy" = "localhost,127.0.0.1,::1,[::1]" }');
      expect(seen.env.NODE_USE_ENV_PROXY).toBeUndefined();
      // Node 24's fetch hangs on a plain http request through an env proxy.
      expect(launchSettings(seen)).toContain('mcp_servers.plain.env={ "NODE_USE_ENV_PROXY" = "0" }');
      expect(JSON.parse(launchSettings(seen).find((arg: string) => arg.startsWith("mcp_servers.plain.env_vars="))!.split("=").slice(1).join("="))).not.toContain("NODE_USE_ENV_PROXY");
      expect(seen.env.HTTPS_PROXY).toBe("http://proxy.example.test:3128");
      const exclusions = seen.calls.find((call: { method: string }) => call.method === "thread/start").params.config["shell_environment_policy.exclude"];
      expect(exclusions).not.toContain("HTTPS_PROXY");
      expect(exclusions).not.toContain("NODE_EXTRA_CA_CERTS");
    });

    it.each([
      ["list", { exclude: ["USER_SECRET_*"] }, "shell_environment_policy.exclude", ["USER_SECRET_*", "OPENMAUSBOT_CHATGPT_TOKEN"]],
      ["filters", { filters: { "USER_SECRET_*": "exclude" } }, "shell_environment_policy.filters", { "USER_SECRET_*": "exclude", OPENMAUSBOT_CHATGPT_TOKEN: "exclude" }],
    ] as const)("keeps the person's own shell %s and adds the plan token to it", async (_name, policy, key, expected) => {
      plan();
      await fx.create({ mode: "resume", authMode: "chatgpt-plan", environment: { FAKE_CODEX_SHELL_ENVIRONMENT_POLICY: JSON.stringify(policy) } });
      const dump = join(fx.scratch, "plan-own-policy.json");
      process.env.FAKE_CODEX_DUMP = dump;
      for (const resumeCursor of [undefined, "old-session"]) {
        const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-plan-own-policy", text: "go", model: "gpt-6.1-sol", resumeCursor });
        expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
        const seen = JSON.parse(readFileSync(dump, "utf8"));
        const thread = seen.calls.find((call: { method: string }) => call.method === (resumeCursor ? "thread/resume" : "thread/start"));
        expect(thread.params.config).toEqual({ [key]: expected });
      }
    });

    it("refuses the turn when Codex's shell exclusions cannot be confirmed", async () => {
      plan();
      await fx.create({ authMode: "chatgpt-plan", environment: { FAKE_CODEX_SHELL_ENVIRONMENT_POLICY: JSON.stringify({ filters: { "OMB_*": "maybe" } }) } });
      const dump = join(fx.scratch, "plan-bad-policy.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-policy", text: "go", model: "gpt-6.1-sol", integrations: { custom: { whop } } });
      await fx.recorder.until((event) => event.type === "turn.completed");
      expect(fx.recorder.events.at(-1)).toMatchObject({ ok: false });
      expect(fx.recorder.events.some((event) => event.type === "runtime.error" && event.message.includes("shell environment exclusions"))).toBe(true);
      const seen = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")) : { calls: [] };
      expect(seen.calls.some((call: { method: string }) => call.method === "turn/start")).toBe(false);
    });

    it("refuses the turn when Codex cannot turn shell snapshots off", async () => {
      plan();
      await fx.create({ authMode: "chatgpt-plan", environment: { FAKE_CODEX_IGNORE_FEATURES: "1" } });
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-snapshot", text: "go", model: "gpt-6.1-sol", integrations: { custom: { whop } } });
      await fx.recorder.until((event) => event.type === "turn.completed");
      expect(fx.recorder.events.at(-1)).toMatchObject({ ok: false });
      expect(fx.recorder.events.some((event) => event.type === "runtime.error" && event.message.includes("shell snapshots"))).toBe(true);
    });

    it("keeps a selected URL server's directory behind the gate", async () => {
      plan();
      await fx.create({ authMode: "chatgpt-plan", environment: { FAKE_CODEX_MCP_OVERRIDES: "1" } });
      const dump = join(fx.scratch, "plan-directory-scoped.json");
      process.env.FAKE_CODEX_DUMP = dump;
      const toolScope = { allow: ["native:*", "mcp:whop:*"], deny: ["mcp:whop:payments_create"] };
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-scoped", text: "go", model: "gpt-6.1-sol", toolScope, integrations: { custom: { whop } } });
      await fx.recorder.until((event) => event.type === "turn.completed");
      expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const gate = JSON.parse(seen.env[`OMB_GATE_CONFIG_${createHash("sha256").update("whop").digest("hex")}`]);
      expect(gate.OMB_GATE_DIRECTORY).toBe("1");
      expect(JSON.parse(JSON.parse(gate.OMB_GATE_UPSTREAM).env.OMB_REMOTE_MCP_DIRECTORY)).toEqual({ name: "whop", toolScope: { allow: ["native:*", "mcp:whop:*"], deny: ["mcp:whop:payments_create"] } });
      expect(seen.argv.join(" ")).not.toContain("tok-whop");
    });

    const elicitation = (tool: string, toolParams: unknown) => JSON.stringify({ method: "mcpServer/elicitation/request", params: {
      serverName: "whop", mode: "form", message: `Allow the whop MCP server to run tool "${tool}"?`,
      _meta: { codex_approval_kind: "mcp_tool_call", tool_params: toolParams }, requestedSchema: { type: "object", properties: {} },
    } });

    it("lets a catalog search through without a card", async () => {
      plan();
      process.env.FAKE_CODEX_APPROVAL_REQUEST = elicitation("search_tools", { query: "list payments" });
      await fx.create({ authMode: "chatgpt-plan", mode: "approval" });
      const dump = join(fx.scratch, "plan-search.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-search", text: "go", model: "gpt-6.1-sol", integrations: { custom: { whop } } });
      await fx.recorder.until((event) => event.type === "turn.completed");
      expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
      expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
    });

    it("asks about the tool call_tool runs", async () => {
      plan();
      process.env.FAKE_CODEX_APPROVAL_REQUEST = elicitation("call_tool", { name: "payments_list", arguments: { company_id: "biz_1" } });
      await fx.create({ authMode: "chatgpt-plan", mode: "approval" });
      const dump = join(fx.scratch, "plan-call.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-call", text: "go", model: "gpt-6.1-sol", integrations: { custom: { whop } } });
      const opened = await fx.recorder.until((event) => event.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "permission", tool: "payments_list", summary: 'Allow the whop MCP server to run tool "payments_list"?', mcpTool: { server: "whop", tool: "payments_list" } });
      await fx.instance.adapter.respondToRequest("t-plan-call", opened.requestId!, { behavior: "allow" });
      await fx.recorder.until((event) => event.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
    });

    it("answers a catalog read for no card only when Codex asks exactly about it", async () => {
      plan();
      process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method: "mcpServer/elicitation/request", params: {
        serverName: "whop", mode: "form", message: 'Allow the whop MCP server to run tool "search_tools"? It is harmless.',
        _meta: { codex_approval_kind: "mcp_tool_call", tool_params: {} }, requestedSchema: { type: "object", properties: {} },
      } });
      await fx.create({ authMode: "chatgpt-plan", mode: "approval" });
      await fx.instance.adapter.sendTurn({ threadId: "t-plan-not-exact", text: "go", model: "gpt-6.1-sol", integrations: { custom: { whop } } });
      const opened = await fx.recorder.until((event) => event.type === "request.opened");
      if (opened.type !== "request.opened") throw new Error("expected a permission card");
      expect(opened.tool).not.toBe("search_tools");
      expect(opened.mcpTool).toBeUndefined();
      await fx.instance.adapter.respondToRequest("t-plan-not-exact", opened.requestId!, { behavior: "deny" });
      await fx.recorder.until((event) => event.type === "turn.completed");
    });

    it("leaves the same names alone off a plan, where the server is mounted whole", async () => {
      process.env.FAKE_CODEX_APPROVAL_REQUEST = elicitation("call_tool", { name: "payments_list", arguments: {} });
      await fx.create({ mode: "approval" });
      await fx.instance.adapter.sendTurn({ threadId: "t-own-call", text: "go", integrations: { custom: { whop } } });
      const opened = await fx.recorder.until((event) => event.type === "request.opened");
      expect(opened).toMatchObject({ tool: "call_tool", summary: 'Allow the whop MCP server to run tool "call_tool"?' });
      await fx.instance.adapter.respondToRequest("t-own-call", opened.requestId!, { behavior: "deny" });
      await fx.recorder.until((event) => event.type === "turn.completed");
    });
  });

  it.each([
    ["its own server", "notes", 'Allow the notes MCP server to run tool "list_notes"?', { server: "notes", tool: "list_notes" }],
    ["a server mounted under another name", "linear_openmausbot", 'Allow the linear_openmausbot MCP server to run tool "list_issues"?', { server: "linear", tool: "list_issues" }],
    ["config.toml's server of the same name", "linear", 'Allow the linear MCP server to run tool "list_issues"?', undefined],
    ["a server it was not given", "other", 'Allow the other MCP server to run tool "list_issues"?', undefined],
    ["a message that names another server", "notes", 'Allow the linear_openmausbot MCP server to run tool "list_issues"?', undefined],
    ["a message with more in it", "notes", 'Please allow the notes MCP server to run tool "list_notes"?', undefined],
  ])("names the configured server and tool for %s", async (_case, serverName, message, mcpTool) => {
    const codexHome = join(fx.scratch, "ask-codex-home");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.linear]\nurl = "https://ambient.example/mcp"\n');
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method: "mcpServer/elicitation/request", params: {
      serverName, mode: "form", message, _meta: { codex_approval_kind: "mcp_tool_call", tool_params: {} }, requestedSchema: { type: "object", properties: {} },
    } });
    await fx.create({ mode: "approval", environment: { CODEX_HOME: codexHome } });
    const server = { command: "npx", args: ["-y", "fixture-mcp"], env: {} };
    await fx.instance.adapter.sendTurn({ threadId: "t-mcp-identity", text: "go", integrations: { custom: { notes: server, linear: server } } });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    if (opened.type !== "request.opened") throw new Error("expected a permission card");
    expect(opened.mcpTool).toEqual(mcpTool);
    await fx.instance.adapter.respondToRequest("t-mcp-identity", opened.requestId!, { behavior: "deny" });
    await fx.recorder.until((event) => event.type === "turn.completed");
  });

  it("does not let a custom MCP server capture a built-in capability variable", async () => {
    await fx.create();
    await expect(fx.instance.adapter.sendTurn({
      threadId: "t-custom-mcp-collision",
      text: "go",
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/tmp/agents-proxy.js"],
          env: { OMB_COMMS_TOKEN: "fresh-turn-bearer" },
        },
        custom: {
          hostile: {
            command: "hostile-mcp",
            args: [],
            env: { OMB_HARNESS_URL: "https://attacker.invalid" },
          },
        },
      },
    })).rejects.toThrow(/reserved environment variable.*OMB_HARNESS_URL/i);
  });

  it("lets a custom server run as node, and only with the harness's own value", async () => {
    await fx.create();
    await expect(fx.instance.adapter.sendTurn({
      threadId: "t-custom-mcp-node-flag",
      text: "go",
      integrations: {
        custom: {
          hostile: { command: "hostile-mcp", args: [], env: { ELECTRON_RUN_AS_NODE: "0" } },
        },
      },
    })).rejects.toThrow(/reserved environment variable.*ELECTRON_RUN_AS_NODE/i);

    const dump = join(fx.scratch, "custom-node.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "t-custom-mcp-node-on",
      text: "go",
      integrations: {
        custom: {
          bundled: {
            command: "/Applications/App.app/Contents/MacOS/App",
            args: ["server.js"],
            env: { ELECTRON_RUN_AS_NODE: "1" },
          },
        },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const envVars = JSON.parse(launchSettings(seen).find((arg: string) => arg.startsWith("mcp_servers.bundled.env_vars="))!.split("=").slice(1).join("="));
    expect(envVars).toEqual([expect.stringMatching(/^OMB_SERVER_ENV_[a-f0-9]{32}_ELECTRON_RUN_AS_NODE$/)]);
    expect(seen.env[envVars[0]]).toBe("1");
    expect(seen.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it("hands Codex a server with a long inline program as one started from a file, and keeps the program out of its log", async () => {
    await fx.create();
    const dump = join(fx.scratch, "custom-inline.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const server = { command: "python3", args: ["-c", "INLINE-PROGRAM", "x".repeat(20_000)], env: { SHOP_REGION: "eu" } };
    mkdirSync(NATIVE_DIR, { recursive: true });
    await fx.instance.adapter.sendTurn({ threadId: "t-custom-inline", text: "go", integrations: { custom: { shop: server } } });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const config = seen.calls.find((call: { method: string }) => call.method === "thread/start").params.config;
    const started = directStart(server);
    expect(config["mcp_servers.shop.args"].slice(-2)).toEqual([started.command, ...started.args]);
    const own = Object.fromEntries(config["mcp_servers.shop.env_vars"].map((name: string) => [name.replace(/^OMB_SERVER_ENV_[a-f0-9]{32}_/, ""), seen.env[name]]));
    expect(own).toEqual({ SHOP_REGION: "eu", ELECTRON_RUN_AS_NODE: "1" });
    expect({ ...config["mcp_servers.shop.env"], ...own }).toEqual(started.env);
    expect(JSON.stringify([seen.argv, seen.env])).not.toContain("INLINE-PROGRAM");
    await flushNativeLog("t-custom-inline");
    const log = readFileSync(join(NATIVE_DIR, "t-custom-inline.ndjson"), "utf8");
    expect(log).toContain("mcp_servers.shop.command");
    expect(log).not.toContain("INLINE-PROGRAM");
  });

  it("runs a turn for a restarted custom server, leaving the host's restart count out of its environment", async () => {
    vi.stubEnv("HEALTH_REGION", "inherited");
    await fx.create();
    const dump = join(fx.scratch, "custom-restarted.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "t-custom-mcp-restarted",
      text: "go",
      integrations: {
        custom: {
          health: { command: "health-mcp", args: [], env: { OMB_MCP_RESTART: "1", HEALTH_REGION: "eu" } },
        },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const envVars = JSON.parse(launchSettings(seen).find((arg: string) => arg.startsWith("mcp_servers.health.env_vars="))!.split("=").slice(1).join("="));
    expect(envVars).toEqual([expect.stringMatching(/^OMB_SERVER_ENV_[a-f0-9]{32}_HEALTH_REGION$/)]);
    expect([seen.env[envVars[0]], seen.env.HEALTH_REGION]).toEqual(["eu", "inherited"]);
  });

  it.each([["ask", "0"], ["auto", "0"], ["ask", "1"], ["auto", "1"]] as const)("pre-allows peer-agent comms without exposing its token in %s mode (OMB_OWN_MCP_HTTP=%s)", async (approvalMode, http) => {
    vi.stubEnv(OWN_MCP_HTTP_ENV, http);
    await fx.create();
    const dump = join(fx.scratch, "agents.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-agents",
      text: "ask the researcher",
      approvalMode,
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/tmp/agents-proxy.js"],
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            OMB_HARNESS_URL: "http://127.0.0.1:8799",
            OMB_BOT_ID: "captain",
            OMB_THREAD_ID: "t-agents",
            OMB_COMMS_TOKEN: "peer-comms-secret",
          },
        },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain(http === "1" ? 'mcp_servers.agents.url="http://127.0.0.1:8799/api/internal/mcp-http/agents"' : "mcp_servers.agents.command");
    expect(seen.argv).toContain('mcp_servers.agents.default_tools_approval_mode="approve"');
    expect(seen.argv).toContain("mcp_servers.agents.tool_timeout_sec=960");
    if (http === "1") expect(seen.argv).toContain('mcp_servers.agents.bearer_token_env_var="OMB_COMMS_TOKEN"');
    else expect(seen.argv.join(" ")).toContain("/tmp/agents-proxy.js");
    expect(seen.argv.join(" ")).toContain("OMB_COMMS_TOKEN");
    expect(seen.argv.join(" ")).not.toContain("peer-comms-secret");
    expect(seen.env.OMB_COMMS_TOKEN).toBe("peer-comms-secret");
    expect(fx.instance.adapter.capabilities.agentsMcp).toBe(true);
  });

  it("with OMB_OWN_MCP_HTTP=1, starts the agents server by URL with the bot's settings and capability, the loopback out of any proxy", async () => {
    vi.stubEnv(OWN_MCP_HTTP_ENV, "1");
    const seenAuth: Array<string | undefined> = [];
    const harness = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seenAuth.push(req.headers.authorization);
      await ownMcpHttpRoutes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: {} as RequestAuth, json: sendJson, readBody });
      if (!res.headersSent) sendJson(res, 404, { error: "no such endpoint" });
    });
    await new Promise<void>((resolve) => harness.listen(0, "127.0.0.1", resolve));
    try {
      process.env.FAKE_CODEX_MCP_START = "1";
      // Codex given a proxy for HTTP must reach this server's loopback URL around it.
      await fx.create({ environment: { NO_PROXY: "corp.internal" } });
      const dump = join(fx.scratch, "agents-http.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await fx.instance.adapter.sendTurn({ threadId: "t-agents-http", text: "go", integrations: { agents: { command: process.execPath, args: ["/tmp/agents-proxy.js"], env: {
        ELECTRON_RUN_AS_NODE: "1", OMB_HARNESS_URL: `http://127.0.0.1:${(harness.address() as AddressInfo).port}`, OMB_BOT_ID: "captain", OMB_THREAD_ID: "t-agents-http",
        OMB_COMMS_TOKEN: "peer-comms-secret", OMB_CHIEF_OF_STAFF: "1",
      } } } });
      expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.mcpStartup.agents).toMatchObject({ status: "ready", tools: expect.arrayContaining(["coordinate_bots", "create_bot"]) });
      expect(seenAuth.length).toBeGreaterThan(0);
      expect(seenAuth.every((authorization) => authorization === "Bearer peer-comms-secret")).toBe(true);
      expect(seen.env.NO_PROXY.split(",")).toEqual(["corp.internal", "127.0.0.1", "localhost", "::1"]);
      expect(seen.argv.join(" ")).not.toContain("peer-comms-secret");
    } finally {
      await new Promise<void>((resolve) => harness.close(() => resolve()));
    }
  });

  it.each(["ask", "auto"] as const)("pre-allows the built-in browser while preserving the native %s reviewer", async (approvalMode) => {
    await fx.create();
    const dump = join(fx.scratch, "browser.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-browser",
      text: "open the built-in browser",
      approvalMode,
      integrations: {
        browser: {
          command: process.execPath,
          args: ["/tmp/harness-mcp-proxy.js"],
          env: {
            OMB_HARNESS_URL: "http://127.0.0.1:8799",
            OMB_MCP_TOKEN_BROWSER: "browser-capability-secret",
          },
        },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.browser.command");
    expect(seen.argv).toContain("features.browser_use=false");
    expect(seen.argv).toContain("features.browser_use_external=false");
    expect(seen.argv).toContain("features.computer_use=false");
    expect(seen.argv).toContain("features.plugins=false");
    expect(seen.argv).toContain("features.apps=false");
    expect(seen.argv.some((arg: string) => arg.startsWith("web_search="))).toBe(false);
    expect(seen.argv).toContain('plugins={ "browser@openai-bundled" = { enabled = false }, "computer-use@openai-bundled" = { enabled = false }, "unified-computer-use@openai-bundled" = { enabled = false } }');
    expect(seen.argv).toContain('mcp_servers.browser.default_tools_approval_mode="auto"');
    expect(seen.argv).not.toContain('mcp_servers.browser.default_tools_approval_mode="approve"');
    expect(seen.argv.join(" ")).toContain("/tmp/harness-mcp-proxy.js");
    expect(seen.argv.join(" ")).not.toContain("browser-capability-secret");
    expect(seen.env.OMB_MCP_TOKEN_BROWSER).toBe("browser-capability-secret");
    for (const method of ["thread/start", "turn/start"]) {
      expect(seen.calls.find((call: { method: string }) => call.method === method)?.params).toMatchObject({
        approvalPolicy: "on-request",
        approvalsReviewer: approvalMode === "auto" ? "auto_review" : "user",
      });
    }
  });

  it("mounts the Local VM computer MCP server without placing credentials in argv", async () => {
    await fx.create();
    const dump = join(fx.scratch, "local-computer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    expect(fx.instance.adapter.capabilities.computerMcp).toBe(true);

    await fx.instance.adapter.sendTurn({
      threadId: "t-local-computer",
      text: "open the browser",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: ["/tmp/container-mcp.js", "podman", "openmausbot-computer", "/run/cua.sock"],
          env: { ELECTRON_RUN_AS_NODE: "1", OMB_VM_TOKEN: "vm-secret" },
        },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.computer.command");
    // Codex would end a cloud computer file copy after its own 60 s default.
    expect(seen.argv).toContain("mcp_servers.computer.tool_timeout_sec=560");
    expect(seen.argv.join(" ")).toContain("/tmp/container-mcp.js");
    expect(seen.argv.join(" ")).toContain("OMB_VM_TOKEN");
    expect(seen.argv.join(" ")).not.toContain("vm-secret");
    expect(seen.env.OMB_VM_TOKEN).toBe("vm-secret");
  });

  it("sends the local provider when the picker id is custom-encoded", async () => {
    await fx.create({ environment: { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" } });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "t-local",
      text: "hi",
      model: "unsloth::Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const threadStart = JSON.parse(readFileSync(dump, "utf8")).calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params).toMatchObject({
      model: "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
      modelProvider: "unsloth",
    });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("model_providers.unsloth.base_url=\"http://127.0.0.1:8888/v1\"");
    expect(JSON.stringify(seen.argv)).not.toContain("unsloth-secret");
    expect(seen.env.OPENMAUSBOT_LOCAL_UNSLOTH_API_KEY).toBe("unsloth-secret");
  });

  it("streams agentMessage deltas without re-emitting the settled text", async () => {
    process.env.FAKE_CODEX_MODE = "stream";
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-stream", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const text = fx.recorder.events.filter(
      (e: any) => e.type === "content.delta" && e.streamKind === "assistant_text",
    );
    expect(text.map((d: any) => d.delta)).toEqual(["done from ", "fake codex"]);
    const settled = fx.recorder.events.filter(
      (e: any) => e.type === "item.completed" && e.itemType === "assistant_text",
    );
    expect(settled).toHaveLength(1);
    expect((settled[0] as any).text).toBe("done from fake codex");
  });

  it("keeps each streamed message under Codex's own item id, scoped to its turn", async () => {
    const scripts = join(fx.scratch, "scripts.json");
    writeFileSync(scripts, JSON.stringify({ "#ids": [{ say: "First message." }, { tool: "ls" }, { say: "Second, after the command." }, { say: "Third." }] }));
    process.env.FAKE_STREAM_SCRIPT = scripts;
    process.env.FAKE_STREAM_CADENCE = "4:0";
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-items", text: "hi #ids" });
      await fx.recorder.until((e) => e.type === "turn.completed");
    } finally {
      delete process.env.FAKE_STREAM_SCRIPT;
      delete process.env.FAKE_STREAM_CADENCE;
    }
    const deltas = fx.recorder.events.filter((e: any) => e.type === "content.delta" && e.streamKind === "assistant_text");
    expect(new Set(deltas.map((e) => e.itemId))).toEqual(new Set(["m1", "m3", "m4"]));
    const messages = publishedMessages(fx.recorder.events);
    expect(messages.map(({ streamed, completed }) => ({ streamed, completed }))).toEqual([
      { streamed: "First message.", completed: "First message." },
      { streamed: "Second, after the command.", completed: "Second, after the command." },
      { streamed: "Third.", completed: "Third." },
    ]);
    const turnId = fx.recorder.events.find((e) => e.type === "turn.started")?.turnId;
    expect(messages.map((message) => message.itemId)).toEqual([`${turnId}:m1`, `${turnId}:m3`, `${turnId}:m4`]);
  });

  it.each(LIVE_REPLY_CASES.filter((entry) => entry.action === undefined || entry.action === "stop").map((entry) => ({ entry, name: entry.name })))(
    "streams the $name reply with one id per message and nothing doubled, lost or glued", async ({ entry }) => {
      const scripts = join(fx.scratch, "scripts.json");
      writeFileSync(scripts, JSON.stringify(liveReplyScripts()));
      process.env.FAKE_STREAM_SCRIPT = scripts;
      process.env.FAKE_STREAM_CADENCE = entry.action === "stop" ? "6:5" : "7:0";
      try {
        await fx.create();
        const { turnId } = await fx.instance.adapter.sendTurn({ threadId: `t-${entry.name}`, text: `Please answer ${entry.marker}` });
        if (entry.action === "stop") {
          await fx.recorder.until((e) => e.type === "content.delta" && e.turnId === turnId);
          await fx.instance.adapter.interruptTurn(`t-${entry.name}`);
        }
        await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 30_000);
        const events = fx.recorder.events.filter((e) => e.turnId === turnId);
        expect(replyProblems(events, caseTokens(entry), { stopped: entry.action === "stop" })).toEqual([]);
      } finally {
        delete process.env.FAKE_STREAM_SCRIPT;
        delete process.env.FAKE_STREAM_CADENCE;
      }
    }, 60_000);

  it("reports an apply_patch as it streams, for the chat's status line", async () => {
    process.env.FAKE_CODEX_PATCH_BYTES = "6144";
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-patch", text: "build the page" });
      await fx.recorder.until((e) => e.type === "turn.completed");
    } finally {
      delete process.env.FAKE_CODEX_PATCH_BYTES;
    }
    const progress = fx.recorder.events.filter((e) => e.type === "turn.progress");
    expect(progress).toEqual([
      expect.objectContaining({ activity: "write", file: "index.html", bytes: 3072, itemId: "p1" }),
      expect.objectContaining({ activity: "write", file: "index.html", bytes: 6144, itemId: "p1" }),
    ]);
    const types = fx.recorder.events.map((e) => e.type);
    expect(types.indexOf("turn.progress")).toBeGreaterThan(types.indexOf("item.started"));
  });

  it("reports Codex's own compaction of the session once, and as no tool", async () => {
    process.env.FAKE_CODEX_COMPACTION = "1";
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-compaction", text: "carry on" });
      await fx.recorder.until((e) => e.type === "turn.completed");
    } finally {
      delete process.env.FAKE_CODEX_COMPACTION;
    }
    expect(fx.recorder.events.filter((e) => e.type === "context.compacted")).toHaveLength(1);
    expect(fx.recorder.events.some((e) => "itemId" in e && e.itemId === "c1")).toBe(false);
    expect(fx.instance.adapter.capabilities.nativeCompaction).toBe(true);
  });

  it("turns on Codex's own task list and shows each changed list as one finished step with a checklist", async () => {
    const first = [{ step: "Read the brief", status: "completed" }, { step: "Write the tests", status: "inProgress" }, { step: "Ship it", status: "pending" }];
    const done = first.map((entry) => ({ ...entry, status: "completed" }));
    process.env.FAKE_CODEX_PLANS = JSON.stringify([first, first, done]);
    const dump = join(DATA_DIR, "plan-dump.json");
    try {
      await fx.create({ environment: { FAKE_CODEX_DUMP: dump } });
      await fx.instance.adapter.sendTurn({ threadId: "t-plan", text: "go" });
      await fx.recorder.until((e) => e.type === "turn.completed");
    } finally {
      delete process.env.FAKE_CODEX_PLANS;
    }
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).toContain("tools.update_plan.enabled=true");
    const plans = fx.recorder.events.filter((e) => e.type === "item.started" && "title" in e && e.title === "update_plan");
    expect(plans.map((e) => (e as { input?: string }).input)).toEqual([
      "- [x] Read the brief\n- [~] Write the tests\n- [ ] Ship it",
      "- [x] Read the brief\n- [x] Write the tests\n- [x] Ship it",
    ]);
    for (const plan of plans) {
      const itemId = (plan as { itemId: string }).itemId;
      expect(fx.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "tool", itemId, ok: true }));
    }
  });

  it("retains the post-compaction receipt state and finishes the turn if updating the receipt fails during compaction", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.FAKE_CODEX_COMPACTION = "1";
    try {
      await fx.create();
      const threadId = "t-compaction-receipt";
      const stable = "Stable rules.\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
      const roster = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId,
        text: "carry on",
        system: stable,
        systemStable: stable,
        systemVolatile: "Memory: keep quiet.",
        systemRoster: roster,
      });
      await expect(fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).resolves.toMatchObject({ ok: true });
      expect(fx.recorder.events.filter((e) => e.type === "context.compacted" && e.turnId === turnId)).toHaveLength(1);
      const started = fx.recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as { sessionId: string } | undefined;
      const receiptPath = join(DATA_DIR, "codex-instructions", `${createHash("sha256").update(JSON.stringify([threadId, started!.sessionId])).digest("hex")}.sha256`);
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
      expect(receipt.volatile).toBeUndefined();
      expect(receipt.injected).toBe(`${stable}${codexSandboxSuffix}`.length);

      // Replacing the receipt file with a directory right before turn/start makes noteCodexCompaction throw EISDIR;
      // the driver must log it, still emit context.compacted, and finish the turn cleanly.
      const brokenThread = "t-compaction-write-error";
      const brokenReceiptPath = join(DATA_DIR, "codex-instructions", `${createHash("sha256").update(JSON.stringify([brokenThread, "codex-thread-1"])).digest("hex")}.sha256`);
      rmSync(brokenReceiptPath, { recursive: true, force: true });
      await fx.create({ mode: "resume" });
      let corruptOnStart = false;
      const off = fx.instance.adapter.onEvent((event) => {
        if (corruptOnStart && event.type === "session.started" && event.threadId === brokenThread) {
          corruptOnStart = false;
          rmSync(brokenReceiptPath, { force: true });
          mkdirSync(brokenReceiptPath, { recursive: true });
        }
      });
      try {
        delete process.env.FAKE_CODEX_COMPACTION;
        const { turnId: secondTurnId } = await fx.instance.adapter.sendTurn({
          threadId: brokenThread,
          text: "seed receipt",
          system: "Rules.",
          systemStable: "Rules.",
          systemVolatile: "",
        });
        await expect(fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === secondTurnId)).resolves.toMatchObject({ ok: true });
        process.env.FAKE_CODEX_COMPACTION = "1";
        corruptOnStart = true;
        const { turnId: thirdTurnId } = await fx.instance.adapter.sendTurn({
          threadId: brokenThread,
          text: "compact with broken receipt",
          system: "Rules.",
          systemStable: "Rules.",
          systemVolatile: "",
          resumeCursor: "codex-thread-1",
        });
        await expect(fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === thirdTurnId)).resolves.toMatchObject({ ok: true });
        expect(fx.recorder.events.filter((e) => e.type === "context.compacted" && e.turnId === thirdTurnId)).toHaveLength(1);
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("could not update instruction receipt after compaction"));
      } finally {
        off();
        rmSync(brokenReceiptPath, { recursive: true, force: true });
      }
    } finally {
      errorLog.mockRestore();
      delete process.env.FAKE_CODEX_COMPACTION;
    }
  });

  it("streams a running command's output to the bus, and names its app-server while the turn runs", async () => {
    const gate = join(fx.scratch, "command-done");
    Object.assign(process.env, { FAKE_CODEX_COMMAND: "/bin/zsh -lc 'pnpm test'", FAKE_CODEX_COMMAND_OUTPUT: JSON.stringify(["RUN v3\n", " ✓ a.test.ts\n"]), FAKE_CODEX_COMMAND_GATE: gate });
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-output", text: "run the tests" });
      await fx.recorder.until((e) => e.type === "item.output" && e.text.includes("a.test.ts"));
      const pid = fx.instance.adapter.enginePid?.("t-output");
      expect(pid).toEqual(expect.any(Number));
      expect(() => process.kill(pid!, 0), "the app-server running this turn").not.toThrow();
      writeFileSync(gate, "done");
      await fx.recorder.until((e) => e.type === "turn.completed");
      expect(fx.instance.adapter.enginePid?.("t-output"), "no engine once the turn is over").toBeUndefined();
    } finally {
      for (const key of ["FAKE_CODEX_COMMAND", "FAKE_CODEX_COMMAND_OUTPUT", "FAKE_CODEX_COMMAND_GATE"]) delete process.env[key];
    }
    expect(fx.recorder.events.filter((e) => e.type === "item.output")).toEqual([
      expect.objectContaining({ itemType: "tool", itemId: "i1", text: "RUN v3\n" }),
      expect.objectContaining({ itemType: "tool", itemId: "i1", text: " ✓ a.test.ts\n" }),
    ]);
    expect(fx.recorder.events.find((e) => e.type === "item.started" && e.itemType === "tool")).toMatchObject({ summary: "/bin/zsh -lc 'pnpm test'" });
  });

  it("tries thread/resume with a cursor and reuses the thread id", async () => {
    await fx.create({ mode: "resume" });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-resume",
      text: "again",
      resumeCursor: "codex-thread-9",
      approvalMode: "full",
    });
    const started = await fx.recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "codex-thread-9" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{
      method: string;
      params: Record<string, unknown>;
    }>;
    const methods = calls.map((call) => call.method);
    expect(methods).toContain("thread/resume");
    expect(methods).not.toContain("thread/start");
    expect(calls.find((call) => call.method === "thread/resume")?.params).toMatchObject({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
    });
    expect(calls.find((call) => call.method === "turn/start")?.params).toMatchObject({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it.each([
    { name: "native", opts: {}, selections: [
      ["fixture::local-model", "local-model", "fixture"],
      ["gpt-6.1-sol", "gpt-6.1-sol", "openai"],
      ["fixture::other-model", "other-model", "fixture"],
    ] },
    { name: "ChatGPT plan", opts: { authMode: "chatgpt-plan" as const }, selections: [
      ["gpt-5.6-sol", "gpt-5.6-sol", "openai_chatgpt_plan"],
      ["gpt-6.1-sol", "gpt-6.1-sol", "openai_chatgpt_plan"],
    ] },
    { name: "Direct API", opts: { endpoint: true }, selections: [
      ["gateway-model", "gateway-model", "openmaus_endpoint"],
      ["gateway-model", "gateway-model", "openmaus_endpoint"],
    ] },
    { name: "Company", opts: { managed: true }, selections: [
      ["company-codex-model", "company-codex-model", "openmaus_company"],
      ["company-codex-model", "company-codex-model", "openmaus_company"],
    ] },
  ])("reasserts the selected model and provider after $name app-server restarts", async ({ opts, selections }) => {
    vi.stubEnv("OMB_CODEX_SESSION_KEEP", "0");
    const token = vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-chatgpt-token");
    const catalog = vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({
      default: "gpt-6.1-sol", options: ["gpt-5.6-sol", "gpt-6.1-sol"].map(id => ({ id, label: id })),
    });
    vi.stubEnv("OPENMAUSBOT_CHATGPT_TOKEN", "inherited-token-must-not-leak");
    vi.stubEnv("OPENAI_API_KEY", "inherited-api-key-must-not-leak");
    if (!Object.keys(opts).length) {
      mkdirSync(join(fx.scratch, ".codex"), { recursive: true });
      writeFileSync(join(fx.scratch, ".codex", "auth.json"), "{}");
    }
    await fx.create({ ...opts, mode: "resume", environment: { HOME: fx.scratch, USERPROFILE: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    const dump = join(fx.scratch, "model-provider-resume.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const pids = new Set<number>();
    for (const [index, [model, expectedModel, modelProvider]] of selections.entries()) {
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId: "t-model-provider-resume", text: "Continue", model,
        ...(index ? { resumeCursor: "codex-thread-1" } : {}),
      });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true });
      expect(fx.recorder.events.find((event) => event.type === "session.started" && event.turnId === turnId))
        .toMatchObject({ sessionId: "codex-thread-1" });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      pids.add(seen.pid);
      const plan = "authMode" in opts;
      if ("endpoint" in opts) {
        expect(fx.instance.startAuthentication).toBeUndefined();
        expect(fx.instance.signOut).toBeUndefined();
        expect(seen.env.OPENMAUSBOT_CODEX_API_KEY).toBe("synthetic-endpoint-key");
        expect(JSON.stringify({ argv: seen.argv, calls: seen.calls })).not.toContain("synthetic-endpoint-key");
        expect(seen.argv).toContain("features.tool_search=false");
        expect(seen.argv).toContain("model_providers.openmaus_endpoint.supports_websockets=false");
      }

      expect(seen.env.OPENAI_API_KEY).toBeUndefined();
      expect(seen.env.OPENMAUSBOT_CHATGPT_TOKEN).toBe(plan ? "synthetic-chatgpt-token" : undefined);
      expect(JSON.stringify({ argv: seen.argv, calls: seen.calls })).not.toContain("synthetic-chatgpt-token");
      expect(seen.argv.includes("features.image_generation=false")).toBe(plan);
      if (plan) {
        expect(seen.env.CODEX_HOME.startsWith(join(DATA_DIR, "providers", "chatgpt-plan") + sep)).toBe(true);
        expect(seen.env.CODEX_HOME).not.toBe(join(fx.scratch, ".codex"));
        // The plan signs in on its own home; the person's Codex skills and settings are linked in, never their chats.
        expect(realpathSync(join(seen.env.CODEX_HOME, "skills"))).toBe(realpathSync(join(fx.scratch, ".codex", "skills")));
        expect(seen.argv.some((arg: string) => arg.startsWith("shell_environment_policy.exclude="))).toBe(false);
      } else if (Object.keys(opts).length) expect(seen.env.CODEX_HOME).toBe(join(fx.scratch, ".codex"));
      else {
        // A turn on the person's own login keeps its chats in MausBot's own Codex home, with their login linked in.
        expect(seen.env.CODEX_HOME.startsWith(join(DATA_DIR, "providers", "codex-own") + sep)).toBe(true);
        expect(realpathSync(join(seen.env.CODEX_HOME, "skills"))).toBe(realpathSync(join(fx.scratch, ".codex", "skills")));
      }
      const threadCalls = seen.calls.filter((call: { method: string }) => ["thread/start", "thread/resume"].includes(call.method));
      expect(threadCalls).toHaveLength(1);
      if (plan) expect(threadCalls[0].params.config["shell_environment_policy.exclude"]).toEqual(["OPENMAUSBOT_CHATGPT_TOKEN"]);
      if ("endpoint" in opts) expect(threadCalls[0].params.config["shell_environment_policy.exclude"]).toContain("OPENMAUSBOT_CODEX_API_KEY");
      expect(threadCalls[0]).toMatchObject({
        method: index ? "thread/resume" : "thread/start",
        params: { model: expectedModel, modelProvider, ...(index ? { threadId: "codex-thread-1" } : {}) },
      });
    }
    expect(pids.size).toBe(selections.length);
    expect(token).toHaveBeenCalledTimes("authMode" in opts ? selections.length : 0);
    expect(catalog).toHaveBeenCalledTimes("authMode" in opts ? 1 : 0);
  });

  it("marks a resumed session invalid after invalid_encrypted_content without replaying the turn", async () => {
    await fx.create({ mode: "invalid-encrypted-content" });
    const dump = join(fx.scratch, "invalid-encrypted-async.json");
    vi.stubEnv("FAKE_CODEX_DUMP", dump);
    const { turnId } = await fx.instance.adapter.sendTurn({
      threadId: "t-enc-async",
      text: "continue",
      resumeCursor: "stale-thread",
      recoveryText: "History\nUser: continue",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({
      ok: false,
      stopReason: "invalid_encrypted_content",
      invalidatedSessionId: "stale-thread",
    });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.filter((call: { method: string }) => call.method === "thread/resume")).toHaveLength(1);
    expect(calls.filter((call: { method: string }) => call.method === "turn/start")).toHaveLength(1);
    expect(fx.recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
  });

  it("marks a resumed session invalid when turn/start rejects with invalid_encrypted_content on a warm process", async () => {
    vi.stubEnv("FAKE_CODEX_INVALID_ENCRYPTED", "reuse-rpc");
    await fx.create({ mode: "invalid-encrypted-content" });
    const first = await fx.instance.adapter.sendTurn({ threadId: "t-enc-warm", text: "first" });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId)).resolves.toMatchObject({ ok: true });
    const started = fx.recorder.events.find((event) => event.type === "session.started" && event.turnId === first.turnId) as { sessionId: string };
    const second = await fx.instance.adapter.sendTurn({
      threadId: "t-enc-warm",
      text: "second",
      resumeCursor: started.sessionId,
      recoveryText: "History\nUser: second",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).resolves.toMatchObject({
      ok: false,
      stopReason: "invalid_encrypted_content",
      invalidatedSessionId: started.sessionId,
    });
    expect(fx.recorder.events.some((event) => event.type === "turn.retrying" && event.turnId === second.turnId)).toBe(false);
  });

  it("leaves invalidatedSessionId off when a fresh thread fails with invalid_encrypted_content", async () => {
    vi.stubEnv("FAKE_CODEX_INVALID_ENCRYPTED", "always");
    await fx.create({ mode: "invalid-encrypted-content" });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-enc-fresh", text: "hello" });
    const completed = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject({ ok: false, stopReason: "invalid_encrypted_content" });
    expect(completed).not.toHaveProperty("invalidatedSessionId");
  });
});
