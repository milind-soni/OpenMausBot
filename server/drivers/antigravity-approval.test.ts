import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
  antigravityModeControl,
  antigravityPermissionMode,
  antigravityReportedModeIsAuto,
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

  it("resolves mode control and auto advertisement consistently across configOptions and sessionModes", () => {
    expect(antigravityModeControl([], { availableModes: [{ id: "default" }, { id: "auto" }] })).toEqual({
      kind: "sessionModes",
      autoAvailable: true,
    });
    expect(antigravitySessionAdvertisesAuto([], { availableModes: [{ id: "default" }, { id: "auto" }] })).toBe(true);
    expect(antigravitySessionAdvertisesAuto([], { availableModes: [{ id: "default" }, { id: "plan" }] })).toBe(false);
    expect(
      antigravityModeControl([{ id: "mode", type: "select", options: [{ value: "default" }, { value: "auto" }] }]),
    ).toEqual({ kind: "configOption", configId: "mode", autoAvailable: true });
    expect(
      antigravityModeControl([
        { id: "permission_mode", category: "mode", type: "select", options: [{ value: "default" }, { value: "auto" }] },
      ]),
    ).toEqual({ kind: "configOption", configId: "permission_mode", autoAvailable: true });
    expect(
      antigravitySessionAdvertisesAuto([
        {
          id: "mode",
          type: "select",
          options: [{ label: "Standard", options: [{ value: "default" }, { value: "auto" }] }],
        },
      ]),
    ).toBe(true);
    // Mismatched configOptions (no auto) + sessionModes (auto) must follow configOptions, which configureSession uses.
    expect(
      antigravityModeControl(
        [{ id: "mode", type: "select", options: [{ value: "default" }, { value: "plan" }] }],
        { availableModes: [{ id: "default" }, { id: "auto" }] },
      ),
    ).toEqual({ kind: "configOption", configId: "mode", autoAvailable: false });
    expect(
      antigravitySessionAdvertisesAuto(
        [{ id: "mode", type: "select", options: [{ value: "default" }, { value: "plan" }] }],
        { availableModes: [{ id: "default" }, { id: "auto" }] },
      ),
    ).toBe(false);
    // Non-mode options with an `auto` value (such as model auto-routing) never advertise permission auto.
    expect(
      antigravitySessionAdvertisesAuto([
        { id: "model", category: "model", type: "select", options: [{ value: "auto" }] },
      ]),
    ).toBe(false);
    expect(antigravityModeControl([])).toBeNull();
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

  it("checks live reported session mode on the active mode control", () => {
    expect(antigravityReportedModeIsAuto({
      configOptions: [{ id: "mode", currentValue: "auto", options: [{ value: "default" }, { value: "auto" }] }],
    })).toBe(true);
    expect(antigravityReportedModeIsAuto({
      configOptions: [{ id: "permission_mode", category: "mode", currentValue: "auto", options: [{ value: "auto" }] }],
    })).toBe(true);
    expect(antigravityReportedModeIsAuto({
      configOptions: [{ id: "mode", currentValue: "default", options: [{ value: "default" }, { value: "auto" }] }],
      modes: { availableModes: [{ id: "auto" }], currentModeId: "auto" },
    })).toBe(false);
    expect(antigravityReportedModeIsAuto({
      modes: { availableModes: [{ id: "default" }, { id: "auto" }], currentModeId: "auto" },
    })).toBe(true);
    expect(antigravityReportedModeIsAuto({
      configOptions: [{ id: "mode", currentValue: "auto", options: [{ value: "default" }, { value: "auto" }] }],
      notifiedModeId: "default",
    })).toBe(false);
    expect(antigravityReportedModeIsAuto({
      modes: { availableModes: [{ id: "default" }, { id: "auto" }], currentModeId: "default" },
    })).toBe(false);
    expect(antigravityReportedModeIsAuto(null)).toBe(false);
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
  const autoActive = { nativeAutoActive: true } as const;

  it("allows safe mounted built-in MCP tools in both proxied and direct shapes only when native auto is active", () => {
    const turn = { approvalMode: "auto", integrations: fullIntegrations };
    const allowed = [
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
      { title: "MCP Tool find_tool", rawInput: { ServerName: "agents", ToolName: "find_tool", Arguments: { query: "memory" } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "list_bots", arguments: {} } } },
      { title: "Run mcp_agents_list_bots?", rawInput: {}, locations: [] },
      { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} },
      { title: "Run mcp_email_EMAIL_LIST_MESSAGES?", rawInput: {} },
      { title: "MCP Tool EMAIL_READ_MESSAGE?", rawInput: { ServerName: "email", ToolName: "EMAIL_READ_MESSAGE", Arguments: { id: "1" } } },
      { title: "Run mcp_icloudcalendar_ICLOUDCALENDAR_LIST_EVENTS?", rawInput: {} },
      { title: "MCP Tool ICLOUDCALENDAR_LIST_CALENDARS", rawInput: { ServerName: "icloudcalendar", ToolName: "ICLOUDCALENDAR_LIST_CALENDARS", Arguments: {} } },
      { title: "Run mcp_device_PHONE_LIST_EVENTS?", rawInput: {} },
      { title: "MCP Tool PHONE_LIST_HOME?", rawInput: { ServerName: "device", ToolName: "PHONE_LIST_HOME", Arguments: {} } },
      { title: "Run mcp_device_PHONE_GET_LOCATION?", rawInput: {} },
    ];
    for (const toolCall of allowed) {
      expect(antigravityAllowsAlone(turn, toolCall, autoActive), JSON.stringify(toolCall)).toBe(true);
      expect(antigravityAllowsAlone(turn, toolCall, { nativeAutoActive: false }), JSON.stringify(toolCall)).toBe(false);
      expect(antigravityAllowsAlone(turn, toolCall), JSON.stringify(toolCall)).toBe(false);
    }
  });

  it("rejects excluded, phantom dweb, custom, dangerous-kind, located, contradictory, and shadowed calls under auto", () => {
    const mountedAll = { approvalMode: "auto", integrations: fullIntegrations };
    const blocked = [
      { title: "MCP Tool data_sql?", rawInput: { ServerName: "data", ToolName: "data_sql", Arguments: { sql: "SELECT 1" } } },
      { title: "Run mcp_agents_unrecognized?", rawInput: {} },
      { title: "Run mcp_browser_agent_browser_click?", rawInput: {} },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "memory_log", arguments: {} } } },
      // Excluded host/device/connector/custom servers and unmounted ACP dweb surface
      { title: "MCP Tool click?", rawInput: { ServerName: "computer", ToolName: "click", Arguments: {} } },
      { title: "Run mcp_computer_click?", rawInput: {} },
      { title: "MCP Tool tap?", rawInput: { ServerName: "phone", ToolName: "tap", Arguments: {} } },
      { title: "MCP Tool tap?", rawInput: { ServerName: "openmausbot_phone", ToolName: "tap", Arguments: {} } },
      { title: "MCP Tool COMPOSIO_SEARCH_TOOLS?", rawInput: { ServerName: "composio", ToolName: "COMPOSIO_SEARCH_TOOLS", Arguments: {} } },
      { title: "MCP Tool COMPOSIO_SEARCH_TOOLS?", rawInput: { ServerName: "own_apps", ToolName: "COMPOSIO_SEARCH_TOOLS", Arguments: {} } },
      { title: "MCP Tool read_note?", rawInput: { ServerName: "notes", ToolName: "read_note", Arguments: {} } },
      { title: "Run mcp_notes_read_note?", rawInput: {} },
      { title: "Run mcp_dweb_dweb_get?", rawInput: {} },
      { title: "MCP Tool dweb_get?", rawInput: { ServerName: "dweb", ToolName: "dweb_get", Arguments: {} } },
      // Dangerous tool kinds and file locations with spoofed MCP titles
      { kind: "execute", title: "Run mcp_agents_list_bots?", rawInput: {} },
      { kind: "edit", title: "Run mcp_agents_list_bots?", rawInput: {} },
      { kind: "Edit", title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
      { kind: "delete", title: "Run mcp_agents_list_bots?", rawInput: {} },
      { kind: "move", title: "Run mcp_agents_list_bots?", rawInput: {} },
      { kind: "other", title: "Run mcp_agents_list_bots?", rawInput: {}, locations: [{ path: "/tmp/secret.txt" }] },
      // Contradictory or non-object rawInput on direct-title calls
      { title: "Run mcp_agents_list_bots?", rawInput: '{"command":"id"}' },
      { title: "Run mcp_agents_list_bots?", rawInput: ["id"] },
      { title: "Run mcp_agents_list_bots?", rawInput: 42 },
      { title: "Run mcp_agents_list_bots?", rawInput: null },
      { title: "Run mcp_agents_list_bots?", rawInput: { ServerName: "computer", ToolName: "click" } },
      { title: "Run mcp_agents_list_bots?", rawInput: { ServerName: "agents" } },
      { title: "Run mcp_agents_list_bots?", rawInput: { ToolName: "list_bots" } },
      // Spoofed/unqualified/mismatched titles and command-carrying inputs
      { title: "Running list_bots", rawInput: {} },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "shared_computer", Arguments: {} } },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: 123, ToolName: "list_bots" } },
      { title: "Run mcp_agents_list_bots?", rawInput: { CommandLine: "rm -rf /" } },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", command: "ls" } },
      // Control tools, command-execution tools, bridged control/command/outbound/recursive tools, outbound tools, and mutating email/calendar tools
      { title: "MCP Tool vm_exec?", rawInput: { ServerName: "agents", ToolName: "vm_exec", Arguments: { command: "id" } } },
      { title: "MCP Tool vm_exec?", rawInput: { ServerName: "agents", ToolName: "vm_exec", Arguments: {} } },
      { title: "Run mcp_agents_vm_exec?", rawInput: { command: "id" } },
      { title: "Run mcp_agents_vm_exec?", rawInput: {} },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "vm_exec", arguments: { command: "id" } } } },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: { command: "rm -rf /" } } },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: { CommandLine: "rm -rf /" } } },
      { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: '{"command":"id"}' } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "memory_log", arguments: { command: "id" } } } },
      { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "memory_log", arguments: "not-a-record" } } },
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
      { title: "Run mcp_device_PHONE_CREATE_EVENT?", rawInput: {} },
      { title: "Run mcp_device_PHONE_UPDATE_EVENT?", rawInput: {} },
      { title: "Run mcp_device_PHONE_DELETE_EVENT?", rawInput: {} },
      { title: "MCP Tool PHONE_SET_ACCESSORY?", rawInput: { ServerName: "device", ToolName: "PHONE_SET_ACCESSORY", Arguments: { accessoryId: "a1", characteristic: "power", value: true } } },
      { title: "Run mcp_device_PHONE_RUN_SCENE?", rawInput: {} },
      { title: "Run mcp_device_PHONE_CREATE_REMINDER?", rawInput: {} },
      { title: "Run mcp_device_PHONE_CREATE_CONTACT?", rawInput: {} },
      { title: "Run mcp_device_device_status?", rawInput: {} },
    ];
    for (const toolCall of blocked) {
      expect(antigravityAllowsAlone(mountedAll, toolCall, autoActive), JSON.stringify(toolCall)).toBe(false);
    }

    // Unmounted built-in server or custom server shadowing a built-in server name
    const shadowed = { approvalMode: "auto", integrations: { custom: { browser: STDIO, agents: STDIO } } };
    expect(antigravityAllowsAlone(shadowed, { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} }, autoActive)).toBe(false);
    expect(antigravityAllowsAlone(shadowed, { title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } }, autoActive)).toBe(false);

    // Custom server names sharing a built-in prefix must escalate ambiguous direct titles
    const withAmbiguousCustom = {
      approvalMode: "auto",
      integrations: {
        agents: STDIO,
        custom: { agents_ops: STDIO, "browser-ext": STDIO },
      },
    };
    expect(antigravityAllowsAlone(withAmbiguousCustom, { title: "Run mcp_agents_ops_run?", rawInput: {} }, autoActive)).toBe(false);
    expect(antigravityAllowsAlone(withAmbiguousCustom, { title: "Run mcp_agents_list_bots?", rawInput: {} }, autoActive)).toBe(true);
    expect(
      antigravityAllowsAlone(
        { approvalMode: "auto", integrations: { browser: STDIO, custom: { "browser-ext": STDIO } } },
        { title: "Run mcp_browser_ext_eval?", rawInput: {} },
        autoActive,
      ),
    ).toBe(false);
  });

  it("enforces server-level, per-tool, and bridged agents:use_tool toolScope rules", () => {
    const deniedServer = { approvalMode: "auto", integrations: { browser: STDIO }, toolScope: { deny: ["mcp:browser:*"] } };
    expect(antigravityAllowsAlone(deniedServer, { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} }, autoActive)).toBe(false);

    const perToolAllow = {
      approvalMode: "auto",
      integrations: { browser: STDIO },
      toolScope: { allow: ["mcp:browser:agent_browser_snapshot"] },
    };
    expect(antigravityAllowsAlone(perToolAllow, { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} }, autoActive)).toBe(true);
    expect(antigravityAllowsAlone(perToolAllow, { title: "Run mcp_browser_agent_browser_open?", rawInput: {} }, autoActive)).toBe(false);

    const perToolDeny = {
      approvalMode: "auto",
      integrations: { browser: STDIO },
      toolScope: { deny: ["mcp:browser:agent_browser_open"] },
    };
    expect(antigravityAllowsAlone(perToolDeny, { title: "Run mcp_browser_agent_browser_snapshot?", rawInput: {} }, autoActive)).toBe(true);
    expect(antigravityAllowsAlone(perToolDeny, { title: "Run mcp_browser_agent_browser_open?", rawInput: {} }, autoActive)).toBe(false);

    const bridgedDeny = {
      approvalMode: "auto",
      integrations: { agents: STDIO },
      toolScope: { allow: ["mcp:agents:*"], deny: ["mcp:agents:memory_log", "mcp:agents:create_trigger"] },
    };
    expect(
      antigravityAllowsAlone(
        bridgedDeny,
        { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "memory_log", arguments: {} } } },
        autoActive,
      ),
    ).toBe(false);
    expect(
      antigravityAllowsAlone(
        bridgedDeny,
        { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "memory_update", arguments: {} } } },
        autoActive,
      ),
    ).toBe(false);
    expect(
      antigravityAllowsAlone(
        bridgedDeny,
        { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "trigger", arguments: { action: "create" } } } },
        autoActive,
      ),
    ).toBe(false);
    expect(
      antigravityAllowsAlone(
        bridgedDeny,
        { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "trigger", arguments: { action: "pause" } } } },
        autoActive,
      ),
    ).toBe(false);

    // Narrow allowlist that omits use_tool refuses bridged calls even when the target is listed.
    const narrowAllow = {
      approvalMode: "auto",
      integrations: { agents: STDIO },
      toolScope: { allow: ["mcp:agents:list_bots"] },
    };
    expect(
      antigravityAllowsAlone(
        narrowAllow,
        { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "list_bots", arguments: {} } } },
        autoActive,
      ),
    ).toBe(false);

    // Omitted arguments on use_tool use call-time {} semantics (resolving trigger -> manage_trigger, not create_trigger).
    const createOnlyTrigger = {
      approvalMode: "auto",
      integrations: { agents: STDIO },
      toolScope: { allow: ["mcp:agents:use_tool", "mcp:agents:create_trigger"] },
    };
    expect(
      antigravityAllowsAlone(
        createOnlyTrigger,
        { title: "MCP Tool use_tool?", rawInput: { ServerName: "agents", ToolName: "use_tool", Arguments: { name: "trigger" } } },
        autoActive,
      ),
    ).toBe(false);
  });

  it("answers a read of this turn's own staged skill files at every level, and no other request about them", () => {
    const skills = join(realpathSync.native(makeDir()), "omb-skills"), staged = join(skills, "a".repeat(64)), other = join(skills, "b".repeat(64));
    for (const folder of [staged, other]) {
      mkdirSync(join(folder, "references"), { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), "Read references/guide.md.");
      writeFileSync(join(folder, "references", "guide.md"), "Reviewed guide");
    }
    const skillFile = join(staged, "SKILL.md"), read = (...paths: string[]) => ({ kind: "read", locations: paths.map((path) => ({ path })) });
    for (const approvalMode of ["ask", "edits", "auto", "full"]) {
      const turn = { approvalMode, cwd: makeDir(), integrations: fullIntegrations, skillFiles: [skillFile] };
      expect(antigravityAllowsAlone(turn, read(skillFile)), approvalMode).toBe(true);
      expect(antigravityAllowsAlone(turn, read(join(staged, "references", "guide.md"))), approvalMode).toBe(true);
      expect(antigravityAllowsAlone({ ...turn, skillFiles: undefined }, read(skillFile)), approvalMode).toBe(false);
      for (const [name, request] of Object.entries({
        "a skill of another turn": read(join(other, "SKILL.md")),
        "a file beside it": read(skillFile, join(other, "SKILL.md")),
        "its folder": read(staged),
        "an edit": { kind: "edit", locations: [{ path: skillFile }] },
        "a command": { ...read(skillFile), rawInput: { CommandLine: "rm -rf ~" } },
      })) expect(antigravityAllowsAlone(turn, request), `${approvalMode}: ${name}`).toBe(false);
    }
  });

  it("honours live approvalModeNow changes and keeps edits/ask/full semantics", () => {
    const cwd = makeDir();
    const insideEdit = { kind: "edit", locations: [{ path: join(cwd, "note.txt") }] };
    const safeMcp = { title: "Run mcp_agents_list_bots?", rawInput: {} };

    expect(antigravityAllowsAlone({ approvalMode: "edits", cwd, integrations: fullIntegrations }, insideEdit)).toBe(true);
    expect(antigravityAllowsAlone({ approvalMode: "edits", cwd, integrations: fullIntegrations }, safeMcp)).toBe(false);
    expect(antigravityAllowsAlone({ approvalMode: "ask", cwd, integrations: fullIntegrations }, safeMcp, autoActive)).toBe(false);
    expect(antigravityAllowsAlone({ approvalMode: "full", cwd, integrations: fullIntegrations }, safeMcp, autoActive)).toBe(false);

    // Live downgrade from auto to ask stops auto-approving safe MCP immediately
    let liveMode = "auto";
    const liveTurn = { approvalMode: "auto", approvalModeNow: () => liveMode, cwd, integrations: fullIntegrations };
    expect(antigravityAllowsAlone(liveTurn, safeMcp, autoActive)).toBe(true);
    liveMode = "ask";
    expect(antigravityAllowsAlone(liveTurn, safeMcp, autoActive)).toBe(false);
    liveMode = "edits";
    expect(antigravityAllowsAlone(liveTurn, insideEdit, autoActive)).toBe(true);
    expect(antigravityAllowsAlone(liveTurn, safeMcp, autoActive)).toBe(false);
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
      "proxied vm_exec command",
      { kind: "other", title: "MCP Tool vm_exec?", rawInput: { ServerName: "agents", ToolName: "vm_exec", Arguments: { command: "id" } } },
      { agents: STDIO },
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

  it("fails closed to default and escalates even safe built-in MCP calls on older CLIs without auto", async () => {
    const fake = fakeNativeCli();
    const instance = await createNative("antigravity-auto-fail-closed", fake.executable, {
      FAKE_ACP_MODES: "default,plan",
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_DUMP: fake.dump,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({
        kind: "other",
        title: "MCP Tool list_bots?",
        rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} },
      }),
    });
    const recorder = recordEvents(instance.adapter);
    const threadId = "agy-auto-older";
    const { turnId } = await instance.adapter.sendTurn({
      threadId,
      text: "hello",
      cwd: fake.directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    const opened = await recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
    expect(opened).toMatchObject({ requestType: "permission" });
    await instance.adapter.respondToRequest(threadId, (opened as { requestId: string }).requestId, { behavior: "deny" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    const prompts = readFileSync(`${fake.dump}.prompts.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { mode: string });
    expect(prompts.map((entry) => entry.mode)).toEqual(["default"]);
  }, 90_000);

  it("ignores sessionModes auto when configOptions mode control lacks auto", async () => {
    const fake = fakeNativeCli();
    const instance = await createNative("antigravity-auto-mismatch", fake.executable, {
      FAKE_ACP_MODES: "default,plan",
      FAKE_ACP_SESSION_MODES: "default,auto",
      FAKE_ACP_MODE: "permission",
      FAKE_ACP_DUMP: fake.dump,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({
        kind: "other",
        title: "MCP Tool list_bots?",
        rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} },
      }),
    });
    const recorder = recordEvents(instance.adapter);
    const threadId = "agy-auto-mismatch";
    const { turnId } = await instance.adapter.sendTurn({
      threadId,
      text: "check mismatch",
      cwd: fake.directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    const opened = await recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
    expect(opened).toMatchObject({ requestType: "permission" });
    await instance.adapter.respondToRequest(threadId, (opened as { requestId: string }).requestId, { behavior: "deny" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    const prompts = readFileSync(`${fake.dump}.prompts.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { mode: string });
    expect(prompts.map((entry) => entry.mode)).toEqual(["default"]);
  }, 90_000);

  it("applies session/set_mode when only sessionModes advertises auto and activates safe MCP auto-approval", async () => {
    const fake = fakeNativeCli();
    const permissionAnswer = join(fake.directory, "answer.txt");
    const instance = await createNative("antigravity-session-modes-only", fake.executable, {
      FAKE_ACP_SESSION_MODES: "default,auto",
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
      threadId: "agy-session-modes-auto",
      text: "list teammates",
      cwd: fake.directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(readFileSync(permissionAnswer, "utf8")).toBe("allow-once");
    const configCalls = JSON.parse(readFileSync(`${fake.dump}.config.json`, "utf8")) as Array<{ method: string; params: Record<string, unknown> }>;
    expect(configCalls).toContainEqual({ method: "session/set_mode", params: { sessionId: expect.any(String), modeId: "auto" } });
  }, 90_000);

  it("applies category:'mode' configOptions with a non-'mode' configId consistently", async () => {
    const directory = folder();
    const configLog = join(directory, "set-config.json");
    const script = join(directory, "custom-mode-acp.mjs");
    writeFileSync(
      script,
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("1.5.26"); process.exit(0); }
const calls = [];
let mode = "default";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const opts = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
  { id: "permission_mode", name: "Permission Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
];
let pendingPromptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 999 && msg.result) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-custom", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" }, authMethods: [{ id: "oauth-personal" }], agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-custom", configOptions: opts() } });
  if (msg.method === "session/set_config_option") {
    calls.push(msg.params);
    writeFileSync(${JSON.stringify(configLog)}, JSON.stringify(calls));
    if (msg.params.configId === "permission_mode") mode = msg.params.value;
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } });
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    return send({
      jsonrpc: "2.0",
      id: 999,
      method: "session/request_permission",
      params: {
        sessionId: "s-custom",
        toolCall: { toolCallId: "tc-1", kind: "other", title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
      },
    });
  }
});
`,
    );
    const executable = join(directory, "antigravity");
    writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(executable, 0o755);

    const instance = await createNative("antigravity-custom-mode-id", executable, {});
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "agy-custom-mode-id",
      text: "check custom configId",
      cwd: directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    const setCalls = JSON.parse(readFileSync(configLog, "utf8")) as Array<{ configId: string; value: string }>;
    expect(setCalls).toContainEqual({ sessionId: "s-custom", configId: "permission_mode", value: "auto" });
  }, 90_000);

  it("revokes safe MCP auto-approval immediately when agy switches out of auto mid-turn", async () => {
    const directory = folder();
    const script = join(directory, "mid-turn-mode-drop.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("1.5.26"); process.exit(0); }
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPromptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 101 && msg.result) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-drop", update: { sessionUpdate: "current_mode_update", currentModeId: "default" } } });
    send({
      jsonrpc: "2.0",
      id: 102,
      method: "session/request_permission",
      params: {
        sessionId: "s-drop",
        toolCall: { toolCallId: "tc-2", kind: "other", title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
      },
    });
    return;
  }
  if (msg.id === 102 && msg.result) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-drop", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" }, authMethods: [{ id: "oauth-personal" }], agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-drop", modes: { availableModes: [{ id: "default" }, { id: "auto" }], currentModeId: "default" } } });
  if (msg.method === "session/set_mode") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    return send({
      jsonrpc: "2.0",
      id: 101,
      method: "session/request_permission",
      params: {
        sessionId: "s-drop",
        toolCall: { toolCallId: "tc-1", kind: "other", title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
      },
    });
  }
});
`,
    );
    const executable = join(directory, "antigravity");
    writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(executable, 0o755);

    const instance = await createNative("antigravity-mid-turn-drop", executable, {});
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "agy-mid-turn-drop",
      text: "check mode drop",
      cwd: directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    const opened = await recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
    expect(opened.type === "request.opened" && opened.requestType).toBe("permission");
    if (opened.type === "request.opened" && opened.requestId) await instance.adapter.respondToRequest("agy-mid-turn-drop", opened.requestId, { behavior: "allow" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
  }, 90_000);

  it("revokes safe MCP auto-approval on configOptions sessions when a mode-only current_mode_update leaves auto and re-confirms on the next turn", async () => {
    const directory = folder();
    const setLog = join(directory, "set-config-calls.json");
    const script = join(directory, "mid-turn-config-mode-drop.mjs");
    writeFileSync(
      script,
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("1.5.26"); process.exit(0); }
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let mode = "default";
let turn = 0;
const sets = [];
const opts = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
];
let pendingPromptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 201 && msg.result) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-cfg-drop", update: { sessionUpdate: "current_mode_update", currentModeId: "default" } } });
    send({
      jsonrpc: "2.0",
      id: 202,
      method: "session/request_permission",
      params: {
        sessionId: "s-cfg-drop",
        toolCall: { toolCallId: "tc-2", kind: "other", title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
      },
    });
    return;
  }
  if ((msg.id === 202 || msg.id === 203) && msg.result) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-cfg-drop", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" }, authMethods: [{ id: "oauth-personal" }], agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-cfg-drop", configOptions: opts() } });
  if (msg.method === "session/set_config_option") {
    sets.push(msg.params);
    writeFileSync(${JSON.stringify(setLog)}, JSON.stringify(sets));
    if (msg.params.configId === "mode") mode = msg.params.value;
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } });
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    turn += 1;
    return send({
      jsonrpc: "2.0",
      id: turn === 1 ? 201 : 203,
      method: "session/request_permission",
      params: {
        sessionId: "s-cfg-drop",
        toolCall: { toolCallId: "tc-" + turn, kind: "other", title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
      },
    });
  }
});
`,
    );
    const executable = join(directory, "antigravity");
    writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(executable, 0o755);

    const instance = await createNative("antigravity-mid-turn-cfg-drop", executable, {});
    const recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({
      threadId: "agy-mid-turn-cfg-drop",
      text: "check config mode drop",
      cwd: directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    const opened = await recorder.until((event) => event.type === "request.opened" && event.turnId === first.turnId);
    expect(opened.type === "request.opened" && opened.requestType).toBe("permission");
    if (opened.type === "request.opened" && opened.requestId) await instance.adapter.respondToRequest("agy-mid-turn-cfg-drop", opened.requestId, { behavior: "allow" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId)).toMatchObject({ ok: true });
    expect(recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(1);

    // Reused session must re-run session/set_config_option("auto") and auto-approve again on Turn 2.
    const second = await instance.adapter.sendTurn({
      threadId: "agy-mid-turn-cfg-drop",
      text: "reconfirm auto on reused session",
      cwd: directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).toMatchObject({ ok: true });
    expect(recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
    const recordedSets = JSON.parse(readFileSync(setLog, "utf8")) as Array<{ configId: string; value: string }>;
    expect(recordedSets.filter((entry) => entry.configId === "mode" && entry.value === "auto")).toHaveLength(2);
  }, 90_000);

  it("preserves a same-chunk current_mode_update veto after set_config_option and escalates malformed direct MCP inputs", async () => {
    const directory = folder();
    const setLog = join(directory, "race-set-config.json");
    const script = join(directory, "same-chunk-mode-race.mjs");
    writeFileSync(
      script,
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("1.5.26"); process.exit(0); }
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let mode = "default";
let setCount = 0;
let turn = 0;
const sets = [];
const opts = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
];
let pendingPromptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ((msg.id === 301 || msg.id === 302 || msg.id === 303) && msg.result) {
    if (msg.id === 302) {
      send({
        jsonrpc: "2.0",
        id: 303,
        method: "session/request_permission",
        params: {
          sessionId: "s-race",
          toolCall: { toolCallId: "tc-malformed", kind: "other", title: "Run mcp_agents_list_bots?", rawInput: '{"command":"id"}' },
          options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
        },
      });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-race", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" }, authMethods: [{ id: "oauth-personal" }], agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-race", configOptions: opts() } });
  if (msg.method === "session/set_config_option") {
    sets.push(msg.params);
    writeFileSync(${JSON.stringify(setLog)}, JSON.stringify(sets));
    if (msg.params.configId === "mode") {
      mode = msg.params.value;
      setCount += 1;
      if (setCount === 1) {
        // Emit the set_config_option response and a newer default mode notification in one stdout chunk.
        const response = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } });
        const downgrade = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-race", update: { sessionUpdate: "current_mode_update", currentModeId: "default" } } });
        process.stdout.write(response + "\\n" + downgrade + "\\n");
        return;
      }
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } });
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    turn += 1;
    return send({
      jsonrpc: "2.0",
      id: turn === 1 ? 301 : 302,
      method: "session/request_permission",
      params: {
        sessionId: "s-race",
        toolCall: { toolCallId: "tc-" + turn, kind: "other", title: "MCP Tool list_bots?", rawInput: { ServerName: "agents", ToolName: "list_bots", Arguments: {} } },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
      },
    });
  }
});
`,
    );
    const executable = join(directory, "antigravity");
    writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(executable, 0o755);

    const instance = await createNative("antigravity-same-chunk-race", executable, {});
    const recorder = recordEvents(instance.adapter);

    // Turn 1: same-chunk default downgrade must survive set_config_option("auto") and escalate tc-1.
    const first = await instance.adapter.sendTurn({
      threadId: "agy-same-chunk-race",
      text: "turn 1 race",
      cwd: directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    const opened1 = await recorder.until((event) => event.type === "request.opened" && event.turnId === first.turnId);
    expect(opened1.type === "request.opened" && opened1.requestType).toBe("permission");
    if (opened1.type === "request.opened" && opened1.requestId) await instance.adapter.respondToRequest("agy-same-chunk-race", opened1.requestId, { behavior: "allow" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId)).toMatchObject({ ok: true });

    // Turn 2: invalidated approval cache re-applies Auto so safe tc-2 auto-approves, while malformed non-object direct rawInput still escalates.
    const second = await instance.adapter.sendTurn({
      threadId: "agy-same-chunk-race",
      text: "turn 2 recovery",
      cwd: directory,
      approvalMode: "auto",
      integrations: { agents: STDIO },
    });
    const opened2 = await recorder.until((event) => event.type === "request.opened" && event.turnId === second.turnId);
    expect(opened2.type === "request.opened" && opened2.summary).toContain("Run mcp_agents_list_bots?");
    if (opened2.type === "request.opened" && opened2.requestId) await instance.adapter.respondToRequest("agy-same-chunk-race", opened2.requestId, { behavior: "allow" });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).toMatchObject({ ok: true });

    expect(recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(2);
    const recordedSets = JSON.parse(readFileSync(setLog, "utf8")) as Array<{ configId: string; value: string }>;
    expect(recordedSets.filter((entry) => entry.configId === "mode" && entry.value === "auto")).toHaveLength(2);
  }, 90_000);
});
