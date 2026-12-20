import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { antigravityCliSessionMode } from "./antigravity-acp.ts";
import {
  antigravityAllowsAlone,
  antigravityPermissionMode,
  antigravitySessionAdvertisesAuto,
  antigravitySessionMode,
} from "./antigravity-approval.ts";
import { AntigravityDriver } from "./antigravity.ts";

const FAKE_ACP = fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url));
const WINDOWS = process.platform === "win32";

const STDIO = { command: process.execPath, args: ["mcp.js"], env: {} };

describe("Antigravity session mode resolution", () => {
  it("maps approval levels onto Antigravity permission modes including native auto", () => {
    expect(antigravityPermissionMode(false)).toBe("default");
    expect(antigravityPermissionMode(false, "ask")).toBe("default");
    expect(antigravityPermissionMode(false, "edits")).toBe("auto_edit");
    expect(antigravityPermissionMode(false, "auto")).toBe("auto");
    expect(antigravityPermissionMode(false, "full")).toBe("yolo");
    expect(antigravityPermissionMode(true)).toBe("yolo");
    expect(antigravityPermissionMode(true, "auto")).toBe("yolo");
    expect(antigravityPermissionMode(true, "edits")).toBe("yolo");
  });

  it("detects native auto from sessionModes and flat or grouped configOptions", () => {
    expect(antigravitySessionAdvertisesAuto([], { availableModes: [{ id: "default" }, { id: "auto" }] })).toBe(true);
    expect(antigravitySessionAdvertisesAuto([], { availableModes: [{ id: "default" }, { id: "plan" }] })).toBe(false);
    expect(
      antigravitySessionAdvertisesAuto([
        { id: "mode", type: "select", options: [{ value: "default" }, { value: "auto" }] },
      ]),
    ).toBe(true);
    expect(
      antigravitySessionAdvertisesAuto([
        { id: "permission_mode", category: "mode", type: "select", options: [{ value: "auto" }] },
      ]),
    ).toBe(true);
    expect(
      antigravitySessionAdvertisesAuto([
        {
          id: "mode",
          type: "select",
          options: [{ label: "Standard", options: [{ value: "default" }, { value: "auto" }] }],
        },
      ]),
    ).toBe(true);
    // Non-mode options with an `auto` value (such as model auto-routing) never advertise permission auto.
    expect(
      antigravitySessionAdvertisesAuto([
        { id: "model", category: "model", type: "select", options: [{ value: "auto" }] },
      ]),
    ).toBe(false);
    expect(antigravitySessionAdvertisesAuto([])).toBe(false);
  });

  it("fails closed when auto is unadvertised and keeps native CLI off yolo/auto_edit", () => {
    expect(antigravitySessionMode("auto", { nativeCli: true, autoAvailable: true })).toBe("auto");
    expect(antigravitySessionMode("auto", { nativeCli: true, autoAvailable: false })).toBe("default");
    expect(antigravitySessionMode("auto", { nativeCli: false, autoAvailable: true })).toBe("auto");
    expect(antigravitySessionMode("auto", { nativeCli: false, autoAvailable: false })).toBe("default");

    expect(antigravitySessionMode("yolo", { nativeCli: true, autoAvailable: true })).toBe("default");
    expect(antigravitySessionMode("auto_edit", { nativeCli: true, autoAvailable: true })).toBe("default");
    expect(antigravitySessionMode("yolo", { nativeCli: false, autoAvailable: true })).toBe("yolo");
    expect(antigravitySessionMode("auto_edit", { nativeCli: false, autoAvailable: true })).toBe("auto_edit");
    expect(antigravitySessionMode("default", { nativeCli: true, autoAvailable: false })).toBe("default");
    expect(antigravitySessionMode("plan", { nativeCli: true, autoAvailable: false })).toBe("plan");
  });

  it("guards antigravityCliSessionMode options against Array.prototype.map numeric indices", () => {
    expect(["yolo", "auto_edit", "auto", "default", "plan"].map(antigravityCliSessionMode)).toEqual([
      "default",
      "default",
      "default",
      "default",
      "plan",
    ]);
    expect(antigravityCliSessionMode("auto", { autoAvailable: true })).toBe("auto");
    expect(antigravityCliSessionMode("auto", { autoAvailable: false })).toBe("default");
    expect(antigravityCliSessionMode("auto", null as unknown as { autoAvailable?: boolean })).toBe("default");
    expect(antigravityCliSessionMode("yolo", { autoAvailable: true })).toBe("default");
  });
});

describe("antigravityAllowsAlone security matrix", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) removeTempDir(dir);
  });

  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-approval-"));
    dirs.push(dir);
    return dir;
  };

  const fullIntegrations: NonNullable<SendTurnInput["integrations"]> = {
    agents: STDIO,
    browser: STDIO,
    data: STDIO,
    email: STDIO,
    icloudcalendar: STDIO,
    device: STDIO,
    dweb: { url: "http://127.0.0.1:4100" },
    localComputer: STDIO,
    phone: STDIO,
    composio: STDIO,
    composioOwn: STDIO,
    custom: { notes: STDIO },
  };

  it("allows safe mounted built-in MCP tools in both proxied and direct shapes under auto", () => {
    const turn = { approvalMode: "auto", integrations: fullIntegrations };
    const allowed = [
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
      { title: "MCP Tool find_tool", rawInput: { ServerName: "agents", ToolName: "find_tool", Arguments: { query: "memory" } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "memory_log", arguments: {} } } },
      { title: "Run mcp_agents_list_bots?", rawInput: {} },
      { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} },
      { title: "MCP Tool data_sql?", rawInput: { ServerName: "data", ToolName: "data_sql", Arguments: { sql: "SELECT 1" } } },
      { title: "Run mcp_email_EMAIL_LIST_MESSAGES?", rawInput: {} },
      { title: "MCP Tool EMAIL_READ_MESSAGE?", rawInput: { ServerName: "email", ToolName: "EMAIL_READ_MESSAGE", Arguments: { id: "1" } } },
      { title: "Run mcp_icloudcalendar_ICLOUDCALENDAR_LIST_EVENTS?", rawInput: {} },
      { title: "MCP Tool ICLOUDCALENDAR_LIST_CALENDARS", rawInput: { ServerName: "icloudcalendar", ToolName: "ICLOUDCALENDAR_LIST_CALENDARS", Arguments: {} } },
      { title: "Run mcp_device_device_status?", rawInput: {} },
      { title: "Run mcp_dweb_dweb_get?", rawInput: {} },
    ];
    for (const toolCall of allowed) {
      expect(antigravityAllowsAlone(turn, toolCall), JSON.stringify(toolCall)).toBe(true);
    }
  });

  it("rejects excluded, custom, unmounted, shadowed, and scope-denied servers under auto", () => {
    const mountedAll = { approvalMode: "auto", integrations: fullIntegrations };
    const blocked = [
      // Excluded host/device/connector/custom servers even when mounted
      { title: "MCP Tool click?", rawInput: { ServerName: "computer", ToolName: "click", Arguments: {} } },
      { title: "Run mcp_computer_click?", rawInput: {} },
      { title: "MCP Tool tap?", rawInput: { ServerName: "phone", ToolName: "tap", Arguments: {} } },
      { title: "MCP Tool tap?", rawInput: { ServerName: "openmausbot_phone", ToolName: "tap", Arguments: {} } },
      { title: "MCP Tool COMPOSIO_SEARCH_TOOLS?", rawInput: { ServerName: "composio", ToolName: "COMPOSIO_SEARCH_TOOLS", Arguments: {} } },
      { title: "MCP Tool COMPOSIO_SEARCH_TOOLS?", rawInput: { ServerName: "own_apps", ToolName: "COMPOSIO_SEARCH_TOOLS", Arguments: {} } },
      { title: "MCP Tool read_note?", rawInput: { ServerName: "notes", ToolName: "read_note", Arguments: {} } },
      { title: "Run mcp_notes_read_note?", rawInput: {} },
      // Spoofed/unqualified/mismatched titles and command-carrying inputs
      { title: "Running list_bots", rawInput: {} },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "shared_computer", Arguments: {} } },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: 123, ToolName: "list_bots" } },
      { title: "Run mcp_agents_list_bots?", rawInput: { CommandLine: "rm -rf /" } },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", command: "ls" } },
      // Control tools, bridged control/outbound/recursive tools, outbound tools, and mutating email/calendar tools
      { title: "MCP Tool shared_computer?", rawInput: { ServerName: "agents", ToolName: "shared_computer", Arguments: {} } },
      { title: "Run mcp_agents_shared_computer?", rawInput: {} },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "shared_computer" } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: " shared_computer " } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "use_tool" } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "find_tool" } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "post_to_room" } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: {} } },
      { title: "Run mcp_agents_post_to_room?", rawInput: {} },
      { title: "MCP Tool publish_page?", rawInput: { ServerName: "agents", ToolName: "publish_page", Arguments: {} } },
      { title: "Run mcp_email_EMAIL_SEND_MESSAGE?", rawInput: {} },
      { title: "Run mcp_email_EMAIL_SAVE_DRAFT?", rawInput: {} },
      { title: "Run mcp_email_EMAIL_MOVE_MESSAGES?", rawInput: {} },
      { title: "Run mcp_icloudcalendar_ICLOUDCALENDAR_CREATE_EVENT?", rawInput: {} },
      { title: "Run mcp_icloudcalendar_ICLOUDCALENDAR_UPDATE_EVENT?", rawInput: {} },
    ];
    for (const toolCall of blocked) {
      expect(antigravityAllowsAlone(mountedAll, toolCall), JSON.stringify(toolCall)).toBe(false);
    }

    // Unmounted built-in server or custom server shadowing a built-in server name
    const shadowed = { approvalMode: "auto", integrations: { custom: { browser: STDIO, agents: STDIO } } };
    expect(antigravityAllowsAlone(shadowed, { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} })).toBe(false);
    expect(antigravityAllowsAlone(shadowed, { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } })).toBe(false);

    // toolScope enforcement
    const deniedScope = { approvalMode: "auto", integrations: { browser: STDIO }, toolScope: { deny: ["mcp:browser:*"] } };
    expect(antigravityAllowsAlone(deniedScope, { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} })).toBe(false);
    const narrowedScope = { approvalMode: "auto", integrations: { browser: STDIO, data: STDIO }, toolScope: { allow: ["mcp:data:*"] } };
    expect(antigravityAllowsAlone(narrowedScope, { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} })).toBe(false);
    expect(antigravityAllowsAlone(narrowedScope, { title: "Run mcp_data_data_sql?", rawInput: {} })).toBe(true);
  });

  it("honours live approvalModeNow changes and keeps edits/ask/full semantics", () => {
    const cwd = makeDir();
    const insideEdit = { kind: "edit", locations: [{ path: join(cwd, "note.txt") }] };
    const safeMcp = { title: "Run mcp_agents_list_bots?", rawInput: {} };

    expect(antigravityAllowsAlone({ approvalMode: "edits", cwd, integrations: fullIntegrations }, insideEdit)).toBe(true);
    expect(antigravityAllowsAlone({ approvalMode: "edits", cwd, integrations: fullIntegrations }, safeMcp)).toBe(false);
    expect(antigravityAllowsAlone({ approvalMode: "ask", cwd, integrations: fullIntegrations }, safeMcp)).toBe(false);
    expect(antigravityAllowsAlone({ approvalMode: "full", cwd, integrations: fullIntegrations }, safeMcp)).toBe(false);

    // Live downgrade from auto to ask stops auto-approving safe MCP immediately
    let liveMode = "auto";
    const liveTurn = { approvalMode: "auto", approvalModeNow: () => liveMode, cwd, integrations: fullIntegrations };
    expect(antigravityAllowsAlone(liveTurn, safeMcp)).toBe(true);
    liveMode = "ask";
    expect(antigravityAllowsAlone(liveTurn, safeMcp)).toBe(false);
    liveMode = "edits";
    expect(antigravityAllowsAlone(liveTurn, insideEdit)).toBe(true);
    expect(antigravityAllowsAlone(liveTurn, safeMcp)).toBe(false);
  });
});

describe.skipIf(WINDOWS)("Antigravity native CLI ACP auto approval E2E", () => {
  const dirs: string[] = [];
  const instances: ProviderInstance[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const instance of instances.splice(0)) await instance.dispose();
    for (const dir of dirs.splice(0)) removeTempDir(dir);
  });

  function folder(): string {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-auto-e2e-"));
    dirs.push(dir);
    return dir;
  }

  function fakeNativeCli(): { directory: string; executable: string; dump: string } {
    const directory = folder();
    const executable = join(directory, "antigravity");
    writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_ACP)} "$@"\n`);
    chmodSync(executable, 0o755);
    return { directory, executable, dump: join(directory, "dump.json") };
  }

  async function createNative(instanceId: string, executable: string, environment: Record<string, string>) {
    ensureDirs();
    const instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      enabled: true,
      config: { cli: executable, fullAuto: false },
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash",
        FAKE_ACP_AGENT_NAME: "Antigravity ACP Server",
        FAKE_ACP_VERSION: "1.5.26",
        ...environment,
      },
    });
    instances.push(instance);
    return instance;
  }

  it("uses native auto mode when advertised and auto-approves only safe mounted built-in MCP calls", async () => {
    const fake = fakeNativeCli();
    const permissionAnswer = join(fake.directory, "answer.txt");
    const instance = await createNative("antigravity-auto-safe-mcp", fake.executable, {
      FAKE_ACP_MODES: "default,auto,plan",
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_DUMP: fake.dump,
      FAKE_ACP_PERMISSION_ANSWER: permissionAnswer,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({
        kind: "other",
        title: "MCP Tool list_bots?",
        rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} },
      }),
    });
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "agy-auto-safe",
      text: "list teammates",
      cwd: fake.directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(readFileSync(permissionAnswer, "utf8")).toBe("allow-once");
    const prompts = readFileSync(`${fake.dump}.prompts.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { mode: string });
    expect(prompts.map((entry) => entry.mode)).toEqual(["auto"]);
  }, 90_000);

  it.each([
    [
      "host command",
      { kind: "execute", title: "Run shell command", rawInput: { CommandLine: "echo hi", Cwd: "/tmp" } },
      { agents: STDIO },
    ],
    [
      "device/host computer control",
      { kind: "other", title: "MCP Tool click?", rawInput: { ServerName: "computer", ToolName: "click", Arguments: {} } },
      { localComputer: STDIO },
    ],
    [
      "composio connector",
      { kind: "other", title: "MCP Tool COMPOSIO_SEARCH_TOOLS?", rawInput: { ServerName: "composio", ToolName: "COMPOSIO_SEARCH_TOOLS", Arguments: {} } },
      { composio: STDIO },
    ],
    [
      "outbound email send",
      { kind: "other", title: "Run mcp_email_EMAIL_SEND_MESSAGE?", rawInput: { to: "a@example.com" } },
      { email: STDIO },
    ],
  ] as const)("escalates %s under native auto mode", async (label, toolCall, integrations) => {
    const fake = fakeNativeCli();
    const instance = await createNative(`antigravity-auto-escalate-${label.replace(/\W+/g, "-")}`, fake.executable, {
      FAKE_ACP_MODES: "default,auto,plan",
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_DUMP: fake.dump,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(toolCall),
    });
    const recorder = recordEvents(instance.adapter);
    const threadId = `agy-auto-escalate-${label.replace(/\W+/g, "-")}`;
    const { turnId } = await instance.adapter.sendTurn({
      threadId,
      text: `check ${label}`,
      cwd: fake.directory,
      approvalMode: "auto",
      integrations,
    });
    const opened = await recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
    expect(opened).toMatchObject({ requestType: "permission" });
    await instance.adapter.respondToRequest(threadId, (opened as { requestId: string }).requestId, { behavior: "deny" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    const prompts = readFileSync(`${fake.dump}.prompts.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { mode: string });
    expect(prompts.map((entry) => entry.mode)).toEqual(["auto"]);
  }, 90_000);

  it("fails closed to default when an older native CLI does not advertise auto", async () => {
    const fake = fakeNativeCli();
    const instance = await createNative("antigravity-auto-fail-closed", fake.executable, {
      FAKE_ACP_MODES: "default,plan",
      FAKE_ACP_DUMP: fake.dump,
    });
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "agy-auto-older",
      text: "hello",
      cwd: fake.directory,
      approvalMode: "auto",
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    const prompts = readFileSync(`${fake.dump}.prompts.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { mode: string });
    expect(prompts.map((entry) => entry.mode)).toEqual(["default"]);
  }, 90_000);
});
