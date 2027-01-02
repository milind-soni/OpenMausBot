// Pins the agents proxy's tools/list wire byte for byte, from source and from the bundle, and budgets its
// size: every engine converts this JSON for its provider, and it rides every turn. To change a tool on
// purpose, run with UPDATE_AGENTS_CATALOG_GOLDENS=1, review the golden diff, and move BUDGET_BASELINE by hand.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitForExit } from "../testing/cleanup.ts";
import { fitToolListForBudget, toolSchemaProfile } from "../tool-schema-profile.ts";
import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROXY_SOURCE = join(HERE, "agents-proxy.ts");
const GOLDENS = join(HERE, "agents-catalog-goldens");
const UPDATE = process.env.UPDATE_AGENTS_CATALOG_GOLDENS === "1";

interface Profile {
  env: Record<string, string>;
}

const flag = (on: boolean) => (on ? "1" : "0");

/** Every combination agentsIntegration() can produce; a name without "+non-chief" is a Chief of Staff's conversation, and
 * every one is a direct chat whose bot may pick its computer and whose pages sit in its replies, unless it says otherwise. */
function profiles(): Record<string, Profile> {
  const all: Record<string, Profile> = {};
  for (const chief of [true, false]) {
    for (const skills of [false, true]) {
      for (const shared of [false, true]) {
        for (const voice of [false, true]) {
          const name = [skills && "skills", shared && "shared", voice && "voice", !chief && "non-chief"]
            .filter(Boolean).join("+") || "default";
          all[name] = {
            env: {
              OMB_SKILL_AUTHORING_ENABLED: flag(skills),
              OMB_SHARED_COMPUTERS_ENABLED: flag(shared),
              OMB_VOICE_NOTES: flag(voice),
              OMB_SPEECH: flag(voice),
              OMB_CHIEF_OF_STAFF: flag(chief),
              OMB_COMPUTER_SELECTION: "1",
              OMB_INLINE_PAGES: "1",
            },
          };
        }
      }
    }
  }
  for (const name of ["skills+shared+voice", "skills+shared+voice+non-chief"]) {
    all[`${name}+cloud-home`] = { env: { ...all[name]!.env, OMB_CLOUD_HOME: "1" } };
  }
  // Research is on only with a treg key or a Cloud plan and the bot's switch; the fullest profile carries it.
  all["skills+shared+voice+x"] = { env: { ...all["skills+shared+voice"]!.env, OMB_X_RESEARCH: "1", OMB_RESEARCH: "1" } };
  // A Team Cloud mounts message_person; the fullest profile carries it.
  all["skills+shared+voice+x+team"] = { env: { ...all["skills+shared+voice+x"]!.env, OMB_TEAM_PEOPLE: "1" } };
  all["skills+shared+voice+x+team+images"] = { env: { ...all["skills+shared+voice+x+team"]!.env, OMB_IMAGE_GENERATION: "1" } };
  all["default+legacy-switches"] = {
    env: { ...all.default!.env, OMB_ROOM_TURN: "1", OMB_OWN_THREAD_CREATION: "1", OMB_EXTERNAL_RUNTIME: "1", OMB_ACTIVE_WAITS: "0" },
  };
  // The person's MausBot holds a Chief's powers and adds its notification pair; MAUSBOT_ADDS bounds what that costs.
  for (const name of ["default", "skills+shared+voice"]) all[`${name}+mausbot`] = { env: { ...all[name]!.env, OMB_MAUSBOT: "1" } };
  // A chat that can never pick its computer: its Works on is Off, or it works on its team's computer. A room is one too.
  all["default+no-computer-pick"] = { env: { ...all.default!.env, OMB_COMPUTER_SELECTION: "0" } };
  for (const name of ["default", "non-chief"]) all[`${name}+room`] = { env: { ...all[name]!.env, OMB_COMPUTER_SELECTION: "0", OMB_INLINE_PAGES: "0", OMB_ROOM: "1" } };
  // A room thread a meeting was held in mounts meeting_work.
  all["default+room+meeting"] = { env: { ...all["default+room"]!.env, OMB_ROOM_MEETING: "1" } };
  all["default+images"] = { env: { ...all.default!.env, OMB_IMAGE_GENERATION: "1" } };
  // The plan's included app hosting reaches only a Cloud home the Admin wired for it; the fullest profile carries it.
  all["skills+shared+voice+x+team+images+hosting"] = { env: { ...all["skills+shared+voice+x+team+images"]!.env, OMB_APP_HOSTING: "1" } };
  all["default+hosting"] = { env: { ...all.default!.env, OMB_APP_HOSTING: "1" } };
  // generate_video is mounted only while a video key is saved; the fullest profile carries it.
  all["skills+shared+voice+x+team+images+hosting+video"] = { env: { ...all["skills+shared+voice+x+team+images+hosting"]!.env, OMB_VIDEO_GENERATION: "1", OMB_HINDSIGHT: "1", OMB_CALL_PHONE: "1", OMB_APP_WATCH: "1", OMB_WATCH_CUE: "1" } };
  all["default+video"] = { env: { ...all.default!.env, OMB_VIDEO_GENERATION: "1" } };
  // The three Hindsight tools are mounted only in a one-to-one chat whose bot has Hindsight memory here.
  all["default+hindsight"] = { env: { ...all.default!.env, OMB_HINDSIGHT: "1" } };
  // call_phone is mounted only in a one-to-one chat while the owner has a phone bots may ring and Live calls are set up.
  all["default+call-phone"] = { env: { ...all.default!.env, OMB_CALL_PHONE: "1" } };
  // watch_app is mounted only in a one-to-one chat while Watch apps for me is on.
  all["default+app-watch"] = { env: { ...all.default!.env, OMB_APP_WATCH: "1" } };
  // In work the person asked for, trigger and watch_app also say which of the two a wish about email is for.
  all["default+app-watch+cue"] = { env: { ...all["default+app-watch"]!.env, OMB_WATCH_CUE: "1" } };
  // Every Team Cloud bot has the three board tools, in a chat and in a room. The Team profiles without them, the fullest
  // one among them, still pin the rest of the list but no longer ship as they are: see the Gemini check below.
  all["skills+shared+voice+x+team+board"] = { env: { ...all["skills+shared+voice+x+team"]!.env, OMB_TEAM_BOARD: "1" } };
  all["default+room+board"] = { env: { ...all["default+room"]!.env, OMB_TEAM_PEOPLE: "1", OMB_TEAM_BOARD: "1" } };
  // A bot whose person turned groups off; the fullest profile has every group on.
  all["default+tools-off"] = { env: { ...all.default!.env, OMB_TOOLS_OFF: "pages,meetings" } };
  // features.inlinePages off, and any direct chat that work from outside drives: a page comes in a card.
  all["default+page-cards"] = { env: { ...all.default!.env, OMB_INLINE_PAGES: "0" } };
  // A server whose teammateSkills is "off": a Chief keeps its tools but skill_manage loses the teammates action.
  all["skills+teammates-off"] = { env: { ...all.skills!.env, OMB_TEAMMATE_SKILLS: "0" } };
  return all;
}

const PROFILES = profiles();
const CHIEF_ONLY_TOOLS = ["create_bot", "list_team_setup", "list_team_library", "propose_team_setup", "propose_bot_deletion", "manage_room", "retry_thread"];
const CHIEF_TARGET_TOOLS = ["propose_profile", "propose_model"];
const CHIEF_PROFILE_TARGET = " A Chief of Staff may pass for_bot_id (from list_bots) for a requested change to another bot in its section.";
const CHIEF_SKILLS_TARGET = " A Chief of Staff may switch teammates' skills in one go (action teammates).";
const TEAMWORK_TOOLS = ["list_room_targets", "coordinate_bots", "assignment_status", "list_bots", "list_rooms", "list_threads", "close_thread", "start_thread", "post_to_room"];
const MAUSBOT_TOOLS = ["list_unread_notifications", "mark_notifications_read"];
const BOARD_TOOLS = ["board_add", "board_list", "board_update"];
const ROOM_ONLY_TOOLS = ["room_plan"];
const MEETING_ONLY_TOOLS = ["meeting_work"];
/** MausBot's tools may make its list at most this much longer than the same Chief's without them. */
const MAUSBOT_ADDS = 0.02;
const RESEARCH_TOOLS = ["x_search", "research_search", "research_endpoint", "research_call"];
/** Only on the person's own Cloud: never on the fullest profile, a Team Cloud's. */
const OWN_CLOUD_TOOLS = ["ask_for_computer"];
/** The fullest profile, checked in whole; every other one is pinned by tool names, bytes and sha256. */
const FULL = "skills+shared+voice+x+team+images+hosting+video";

/** Bytes when the budget was last set; a profile may move at most 2% either way (lower it to lock in a win). */
const BUDGET_BASELINE: Record<string, number> = {
  "default": 67380,
  "voice": 68484,
  "shared": 69996,
  "shared+voice": 70749,
  "skills": 71915,
  "skills+voice": 73143,
  "skills+shared": 74180,
  "skills+shared+voice": 75408,
  "non-chief": 58722,
  "voice+non-chief": 59950,
  "shared+non-chief": 60987,
  "shared+voice+non-chief": 62215,
  "skills+non-chief": 62961,
  "skills+voice+non-chief": 64189,
  "skills+shared+non-chief": 65299,
  "skills+shared+voice+non-chief": 66454,
  "skills+shared+voice+cloud-home": 75164,
  "skills+shared+voice+non-chief+cloud-home": 66210,
  "default+legacy-switches": 67380,
  "default+mausbot": 68031,
  "skills+shared+voice+mausbot": 76059,
  "skills+shared+voice+x": 79247,
  "skills+shared+voice+x+team": 79247,
  "default+no-computer-pick": 66168,
  "default+room": 62413,
  "default+room+meeting": 63652,
  "non-chief+room": 53879,
  "skills+shared+voice+x+team+images": 82100,
  "default+images": 71088,
  "skills+shared+voice+x+team+images+hosting": 84075,
  "default+hosting": 69655,
  "default+tools-off": 62352,
  "skills+shared+voice+x+team+board": 81409,
  "default+room+board": 64502,
  "skills+teammates-off": 71495,
  "default+page-cards": 68145,
  "skills+shared+voice+x+team+images+hosting+video": 88430,
  "default+hindsight": 68100,
  "default+call-phone": 68288,
  "default+app-watch": 68475,
  "default+app-watch+cue": 68890,
  "default+video": 69181,
};

const RPC_PREFIX = '{"jsonrpc":"2.0","id":1,"result":';

/** One tools/list `result` from a fresh proxy, sliced out of the raw stdout line, never re-serialized. */
async function toolsListWire(entry: string, env: Record<string, string>): Promise<string> {
  // A developer shell or an OpenMausBot turn can carry OMB_* switches; the profile must be the only source.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OMB_")));
  const child = spawn(process.execPath, [entry], {
    env: { ...inherited, OMB_HARNESS_URL: "http://127.0.0.1:9", OMB_BOT_ID: "bot-golden", OMB_THREAD_ID: "thread-golden", OMB_COMMS_TOKEN: "unused", ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline !== -1) resolve(buffer.slice(0, newline));
      });
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`agents proxy exited (${code}) before answering tools/list`)));
      // stdin stays open until the answer is read: on Windows a pipe write in flight dies with the proxy.
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    });
    expect(line.startsWith(RPC_PREFIX) && line.endsWith("}")).toBe(true);
    return line.slice(RPC_PREFIX.length, -1);
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
  }
}

async function wireForEveryProfile(entry: string): Promise<Record<string, string>> {
  const names = Object.keys(PROFILES);
  const wires = await Promise.all(names.map((name) => toolsListWire(entry, PROFILES[name]!.env)));
  return Object.fromEntries(names.map((name, index) => [name, wires[index]!]));
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Tool = { name: string };
const toolsOf = (wire: string) => (JSON.parse(wire) as { tools: Tool[] }).tools;

const goldenPath = join(GOLDENS, "full.tools-list.json");
const manifestPath = join(GOLDENS, "profiles.json");
// Pretty-printed for readable diffs and compared after JSON.parse, so a CRLF checkout cannot fail them.
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

const manifestOf = (wires: Record<string, string>) =>
  Object.fromEntries(Object.entries(wires).map(([name, wire]) => [
    name,
    { bytes: bytes(wire), sha256: sha256(wire), tools: toolsOf(wire).map((tool) => tool.name) },
  ]));

let wires: Record<string, string> = {};

beforeAll(async () => {
  wires = await wireForEveryProfile(PROXY_SOURCE);
  if (UPDATE) {
    writeJson(goldenPath, JSON.parse(wires[FULL]!));
    writeJson(manifestPath, manifestOf(wires));
  }
}, 120_000);

describe("agents proxy tools/list golden", () => {
  it("the fullest profile is byte-identical to its golden", () => {
    const golden = readJson(goldenPath);
    const wire = wires[FULL]!;
    expect(JSON.parse(wire)).toEqual(golden);
    expect(wire).toBe(JSON.stringify(golden));
  });

  it("offers the wait and event tools right after the trigger tools in every chat, with or without a wait, and none in a room", () => {
    for (const [name, wire] of Object.entries(wires)) {
      const names = toolsOf(wire).map((tool) => tool.name);
      const at = names.indexOf("delete_trigger");
      expect(at, name).toBeGreaterThan(-1);
      const waits = PROFILES[name]!.env.OMB_ROOM === "1" ? [] : ["wait_until", "list_waits", "cancel_wait", "automation_event"];
      expect(names.slice(at + 1, at + 1 + waits.length), name).toEqual(waits);
      expect(names.filter((tool) => (/wait/.test(tool) || tool === "automation_event") && tool !== "assignment_status"), name).toEqual(waits);
    }
  });

  it("every profile matches its pinned tool names, byte count and sha256", () => {
    expect(manifestOf(wires)).toEqual(readJson(manifestPath));
  });

  it("every profile is a by-name subset of the full golden, tool bytes included", () => {
    const full = new Map(toolsOf(wires[FULL]!).map((tool) => [tool.name, JSON.stringify(tool)]));
    for (const [name, profile] of Object.entries(PROFILES)) {
      for (const tool of toolsOf(wires[name]!)) {
        if (profile.env.OMB_CLOUD_HOME === "1" && (tool.name === "select_computer" || OWN_CLOUD_TOOLS.includes(tool.name))) continue;
        if (profile.env.OMB_CHIEF_OF_STAFF === "0" && (CHIEF_TARGET_TOOLS.includes(tool.name) || tool.name === "skill_manage")) continue;
        if (profile.env.OMB_MAUSBOT === "1" && MAUSBOT_TOOLS.includes(tool.name)) continue;
        if (profile.env.OMB_TEAMMATE_SKILLS === "0" && tool.name === "skill_manage") continue;
        if (profile.env.OMB_TEAM_BOARD === "1" && BOARD_TOOLS.includes(tool.name)) continue;
        if (profile.env.OMB_ROOM === "1" && ROOM_ONLY_TOOLS.includes(tool.name)) continue;
        if (profile.env.OMB_INLINE_PAGES === "0" && tool.name === "show_html") continue;
        if (profile.env.OMB_ROOM_MEETING === "1" && MEETING_ONLY_TOOLS.includes(tool.name)) continue;
        // The fullest profile's trigger and watch_app say which of the two a wish about email is for.
        if (profile.env.OMB_WATCH_CUE !== "1" && ["trigger", "watch_app"].includes(tool.name)) continue;
        expect(JSON.stringify(tool), `${name}: ${tool.name}`).toBe(full.get(tool.name));
      }
    }
  });

  it("gives every turn the one teamwork surface, with start_thread on the bot itself", () => {
    type SchemaTool = Tool & { description: string; inputSchema: { properties: Record<string, { enum?: string[]; description?: string }> } };
    for (const [name, wire] of Object.entries(wires)) {
      const tools = new Map((toolsOf(wire) as SchemaTool[]).map((tool) => [tool.name, tool]));
      for (const tool of TEAMWORK_TOOLS) expect(tools.has(tool), `${name}: ${tool}`).toBe(true);
      for (const alias of ["delegate_bot", "ask_bot", "send_to_bot", "check_delegation", "wait_delegation"]) expect(tools.has(alias), `${name}: ${alias}`).toBe(false);
      expect(JSON.stringify([...tools.values()])).not.toMatch(/Deprecated alias|works for this release/);
      const coordinate = tools.get("coordinate_bots")!.inputSchema.properties;
      expect(Object.keys(coordinate)).toEqual(["group_id", "bot_ids", "message", "reason", "rework", "thread", "title", "model_selection", "in_my_folder", "reply", "consult", "done_when", "answers", "amend", "files"]);
      expect(coordinate.model_selection).toMatchObject({ type: "string", description: expect.stringContaining('{"instanceId":"codex","model":"gpt-5"}') });
      expect(coordinate.model_selection!.description).toMatch(/thread "new".*list_models/);
      expect(tools.get("list_models")!.description).toMatch(/start_thread or coordinate_bots/);
      expect(coordinate.thread).toMatchObject({ type: "string", description: expect.stringContaining("threadId") });
      expect(coordinate.thread!.enum).toBeUndefined();
      expect(coordinate.reply!.enum).toEqual(["resume", "none"]);
      expect(Object.keys(tools.get("assignment_status")!.inputSchema.properties)).toEqual(["id", "wait_ms"]);
      expect(tools.get("start_thread")!.inputSchema.properties.bot_id).toBeUndefined();
      expect(wire).not.toMatch(/Brief synchronous consultation|DEFAULT FOR ASSIGNING WORK|BLOCKING status tool/);
    }
  });

  // Providers cache a prompt from its start, tools first: one bot's id in a schema makes every other bot rewrite the whole list.
  it("lists the same bytes for two bots of the same role", () => {
    for (const chief of [true, false]) {
      const lists = ["bot-one", "bot-two"].map((botId) => JSON.stringify(availableTools({ ...catalogProfileFromEnv({}), chief, botId })));
      expect(lists[1]).toBe(lists[0]);
      expect(lists[0]).not.toContain("bot-one");
    }
  });


  it("mounts message_person everywhere: every plan's bots can reach the person's Inbox", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    for (const name of Object.keys(PROFILES)) expect(names(wires[name]!), name).toContain("message_person");
  });

  it("mounts ask_for_computer only on a person's own Cloud that is lent their computer, never a Team Cloud", () => {
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect(toolsOf(wires[name]!).some((tool) => tool.name === "ask_for_computer"), name)
        .toBe(profile.env.OMB_CLOUD_HOME === "1" && profile.env.OMB_SHARED_COMPUTERS_ENABLED === "1" && profile.env.OMB_TEAM_PEOPLE !== "1");
    }
    const team = catalogProfileFromEnv({ ...PROFILES["skills+shared+voice+cloud-home"]!.env, OMB_TEAM_PEOPLE: "1", OMB_BOT_ID: "bot-golden" });
    expect(availableTools(team).map((tool) => tool.name)).not.toContain("ask_for_computer");
  });

  it("mounts publish_app and check_app_hosting only where the plan's included app hosting reaches the server, and adds nothing else", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    const HOSTING_TOOLS = ["publish_app", "check_app_hosting"];
    expect(names(wires["default+hosting"]!).filter((tool) => !HOSTING_TOOLS.includes(tool))).toEqual(names(wires.default!));
    for (const [name, profile] of Object.entries(PROFILES)) {
      for (const tool of HOSTING_TOOLS) expect(names(wires[name]!).includes(tool), `${name}: ${tool}`).toBe(profile.env.OMB_APP_HOSTING === "1");
    }
  });

  it("mounts the three board tools where the harness says (every Team Cloud bot), in a chat and in a room, and adds nothing else", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    expect(names(wires["skills+shared+voice+x+team+board"]!).filter((tool) => !BOARD_TOOLS.includes(tool))).toEqual(names(wires["skills+shared+voice+x+team"]!));
    expect(names(wires["default+room+board"]!).filter((tool) => !BOARD_TOOLS.includes(tool))).toEqual(names(wires["default+room"]!));
    for (const [name, profile] of Object.entries(PROFILES)) {
      for (const tool of BOARD_TOOLS) expect(names(wires[name]!).includes(tool), `${name}: ${tool}`).toBe(profile.env.OMB_TEAM_BOARD === "1");
    }
  });

  it("fits a Team Cloud's real fullest list (no Hindsight, call_phone or watch_app: a Team Cloud has none of them), the board tools included, under Gemini's list budget with every name kept", async () => {
    const tools = toolsOf(await toolsListWire(PROXY_SOURCE, { ...PROFILES[FULL]!.env, OMB_TEAM_BOARD: "1", OMB_HINDSIGHT: "0", OMB_CALL_PHONE: "0", OMB_APP_WATCH: "0" })) as Array<Tool & { inputSchema?: unknown }>;
    for (const tool of BOARD_TOOLS) expect(tools.map((one) => one.name)).toContain(tool);
    const gemini = toolSchemaProfile("gemini")!;
    const fitted = fitToolListForBudget(tools, gemini);
    expect(Buffer.byteLength(JSON.stringify(fitted), "utf8")).toBeLessThanOrEqual(gemini.maxListBytes!);
    expect(fitted.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
  }, 60_000);

  it("mounts generate_image and edit_image only when an image provider is set up, and adds nothing else", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    expect(names(wires["default+images"]!).filter((tool) => tool !== "generate_image" && tool !== "edit_image")).toEqual(names(wires.default!));
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect(names(wires[name]!).includes("generate_image"), name).toBe(profile.env.OMB_IMAGE_GENERATION === "1");
    }
  });

  it("mounts generate_video only when a video key is saved, and adds nothing else", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    expect(names(wires["default+video"]!).filter((tool) => tool !== "generate_video")).toEqual(names(wires.default!));
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect(names(wires[name]!).includes("generate_video"), name).toBe(profile.env.OMB_VIDEO_GENERATION === "1");
    }
  });

  it("mounts the Hindsight tools only where the bot has Hindsight memory, and adds nothing else", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    const HINDSIGHT = ["hindsight_recall", "hindsight_reflect", "hindsight_retain"];
    expect(names(wires["default+hindsight"]!).filter((tool) => !HINDSIGHT.includes(tool))).toEqual(names(wires.default!));
    expect(names(wires["default+hindsight"]!)).toEqual(expect.arrayContaining(HINDSIGHT));
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect(names(wires[name]!).includes("hindsight_recall"), name).toBe(profile.env.OMB_HINDSIGHT === "1");
    }
  });

  it("mounts call_phone only where the owner's phone can be rung, and adds nothing else", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    expect(names(wires["default+call-phone"]!).filter((tool) => tool !== "call_phone")).toEqual(names(wires.default!));
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect(names(wires[name]!).includes("call_phone"), name).toBe(profile.env.OMB_CALL_PHONE === "1");
    }
  });

  it("mounts watch_app only while Watch apps for me is on, and adds nothing else but, in work the person asked for, one field of trigger", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    expect(names(wires["default+app-watch"]!).filter((tool) => tool !== "watch_app")).toEqual(names(wires.default!));
    const fields = (wire: string) => Object.keys((toolsOf(wire).find((tool) => tool.name === "trigger") as Tool & { inputSchema: { properties: object } }).inputSchema.properties);
    expect(names(wires["default+app-watch+cue"]!)).toEqual(names(wires["default+app-watch"]!));
    expect(fields(wires["default+app-watch+cue"]!)).toEqual([...fields(wires.default!), "watch_app_cannot"]);
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect([names(wires[name]!).includes("watch_app"), fields(wires[name]!).includes("watch_app_cannot")], name).toEqual([profile.env.OMB_APP_WATCH === "1", profile.env.OMB_WATCH_CUE === "1"]);
    }
  });

  it("gives a page in a card its own show_html, and changes nothing else", () => {
    const others = (name: string) => toolsOf(wires[name]!).filter((tool) => tool.name !== "show_html");
    const page = (name: string) => JSON.stringify(toolsOf(wires[name]!).find((tool) => tool.name === "show_html"));
    expect(others("default+page-cards")).toEqual(others("default"));
    expect(page("default+page-cards")).not.toBe(page("default"));
    for (const room of ["default+room", "non-chief+room", "default+room+meeting", "default+room+board"]) expect(page(room), room).toBe(page("default+page-cards"));
  });

  it("leaves out only the tools of the groups a bot has off", () => {
    const names = (wire: string) => toolsOf(wire).map((tool) => tool.name);
    const PAGE_TOOLS = ["show_html", "publish_page", "unpublish_page", "share"];
    expect(names(wires["default+tools-off"]!)).toEqual(names(wires.default!).filter((tool) => !PAGE_TOOLS.includes(tool)));
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect(names(wires[name]!).includes("show_html"), name).toBe(profile.env.OMB_TOOLS_OFF === undefined);
    }
  });

  it("ignores the switches that once picked a catalog profile", () => {
    expect(wires["default+legacy-switches"]).toBe(wires.default);
    const profile = catalogProfileFromEnv({ OMB_BOT_ID: "bot-golden", OMB_CHIEF_OF_STAFF: "1", OMB_COMPUTER_SELECTION: "1", OMB_INLINE_PAGES: "1", OMB_ROOM_TURN: "1", OMB_OWN_THREAD_CREATION: "1", OMB_EXTERNAL_RUNTIME: "1", OMB_ACTIVE_WAITS: "0" });
    expect(JSON.stringify({ tools: availableTools(profile) })).toBe(wires.default);
    expect(profile).not.toHaveProperty("activeWaits");
    expect(profile).not.toHaveProperty("coordinating");
    expect(profile).not.toHaveProperty("externalRuntime");
    expect(profile).not.toHaveProperty("ownThreadCreation");
  });

  it("shows a Cloud home's bots no Local VM and no this computer, and every other server both", () => {
    type SelectTool = Tool & { inputSchema: { properties: { surface: { enum: string[]; description: string } } } };
    const select = (wire: string) => toolsOf(wire).find((tool) => tool.name === "select_computer") as SelectTool;
    const cloudHome = Object.keys(PROFILES).filter((name) => name.endsWith("+cloud-home"));
    expect(cloudHome).toHaveLength(2);
    for (const name of cloudHome) {
      const desktop = wires[name.slice(0, -"+cloud-home".length)]!;
      const names = toolsOf(wires[name]!).map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(OWN_CLOUD_TOOLS));
      expect(names.filter((tool) => !OWN_CLOUD_TOOLS.includes(tool))).toEqual(toolsOf(desktop).map((tool) => tool.name).filter((tool) => tool !== "vm_exec"));
      expect(select(desktop).inputSchema.properties.surface.enum).toEqual(["auto", "cloud", "vm", "local", "browser"]);
      expect(toolsOf(desktop).map((tool) => tool.name)).toContain("vm_exec");
      const surface = select(wires[name]!).inputSchema.properties.surface;
      expect(surface.enum).toEqual(["auto", "cloud", "browser"]);
      expect(surface.description).not.toMatch(/\b(?:vm|local) =/);
    }
  });

  it("shows only a Chief of Staff the Chief-only tools, and for_bot_id on another bot's profile or model", () => {
    type SchemaTool = Tool & { description: string; inputSchema: { properties: Record<string, unknown> } };
    const nonChief = Object.keys(PROFILES).filter((name) => PROFILES[name]!.env.OMB_CHIEF_OF_STAFF === "0");
    expect(nonChief).toHaveLength(10);
    for (const name of nonChief) {
      const chiefTools = toolsOf(wires[name.startsWith("non-chief") ? name.replace("non-chief", "default") : name.replace("+non-chief", "")]!) as SchemaTool[];
      const tools = new Map((toolsOf(wires[name]!) as SchemaTool[]).map((tool) => [tool.name, tool]));
      expect(chiefTools.map((tool) => tool.name)).toEqual(expect.arrayContaining(CHIEF_ONLY_TOOLS));
      expect([...tools.keys()], name).toEqual(chiefTools.map((tool) => tool.name).filter((tool) => !CHIEF_ONLY_TOOLS.includes(tool)));
      for (const chiefTool of chiefTools.filter((tool) => tools.has(tool.name))) {
        let expected: SchemaTool = chiefTool;
        if (CHIEF_TARGET_TOOLS.includes(chiefTool.name)) {
          const { for_bot_id: forBotId, browserProfile, ...properties } = chiefTool.inputSchema.properties;
          expect(forBotId, `${name}: ${chiefTool.name}`).toBeDefined();
          expect(browserProfile !== undefined, `${name}: ${chiefTool.name}`).toBe(chiefTool.name === "propose_profile");
          expected = { ...chiefTool, description: chiefTool.description.replace(CHIEF_PROFILE_TARGET, ""), inputSchema: { ...chiefTool.inputSchema, properties } };
        }
        if (chiefTool.name === "skill_manage") {
          const { changes, action, ...properties } = chiefTool.inputSchema.properties as Record<string, { enum?: string[] }>;
          expect(changes, `${name}: skill_manage`).toBeDefined();
          expect(action!.enum, `${name}: skill_manage`).toContain("teammates");
          expect(chiefTool.description).toContain(CHIEF_SKILLS_TARGET);
          const ownActions = { ...action, enum: action!.enum!.filter((option) => option !== "teammates") };
          expected = { ...chiefTool, description: chiefTool.description.replace(CHIEF_SKILLS_TARGET, ""), inputSchema: { ...chiefTool.inputSchema, properties: { action: ownActions, ...properties } } };
        }
        expect(JSON.stringify(tools.get(chiefTool.name)), `${name}: ${chiefTool.name}`).toBe(JSON.stringify(expected));
      }
      expect(chiefTools.find((tool) => tool.name === "propose_profile")!.description).toContain(CHIEF_PROFILE_TARGET);
      expect(JSON.stringify(CHIEF_TARGET_TOOLS.map((tool) => tools.get(tool)))).not.toContain("for_bot_id");
      expect(JSON.stringify(tools.get("propose_profile"))).not.toContain("browserProfile");
      for (const trigger of ["trigger_info", "trigger", "delete_trigger"]) {
        expect(tools.get(trigger)!.inputSchema.properties, `${name}: ${trigger}`).toHaveProperty("for_bot_id");
      }
    }
  });

  it("keeps a Chief's tools where the server turned teammates' skills off, leaving out only skill_manage's teammates action", () => {
    type SchemaTool = Tool & { inputSchema: { properties: Record<string, { enum?: string[] }> } };
    const off = toolsOf(wires["skills+teammates-off"]!) as SchemaTool[];
    const chief = toolsOf(wires.skills!) as SchemaTool[];
    expect(off.map((tool) => tool.name)).toEqual(chief.map((tool) => tool.name));
    const skillManage = off.find((tool) => tool.name === "skill_manage")!;
    expect(skillManage.inputSchema.properties.action!.enum).not.toContain("teammates");
    expect(skillManage.inputSchema.properties).not.toHaveProperty("changes");
    expect(JSON.stringify(skillManage)).toBe(JSON.stringify((toolsOf(wires["skills+non-chief"]!) as SchemaTool[]).find((tool) => tool.name === "skill_manage")));
    for (const tool of off.filter((one) => one.name !== "skill_manage")) {
      expect(JSON.stringify(tool), tool.name).toBe(JSON.stringify(chief.find((one) => one.name === tool.name)));
    }
  });

  it("leaves out only what a room, and a chat that can never pick its computer, would be refused", () => {
    const names = (name: string) => toolsOf(wires[name]!).map((tool) => tool.name);
    expect(names("default+no-computer-pick")).toEqual(names("default").filter((tool) => tool !== "select_computer"));
    for (const name of ["default", "non-chief"]) {
      const expected = names(name).filter((tool) => !["select_computer", "wait_until", "list_waits", "cancel_wait", "automation_event", "check_back", "swarm", "set_main_thread", "chat_folders", "handoff"].includes(tool))
        .flatMap((tool) => tool === "react" ? [tool, ...ROOM_ONLY_TOOLS] : [tool]);
      expect(names(`${name}+room`), name).toEqual(expected);
    }
    expect(names("default+room+meeting")).toEqual(names("default+room").flatMap((tool) => tool === "room_plan" ? [tool, ...MEETING_ONLY_TOOLS] : [tool]));
    for (const [name, profile] of Object.entries(PROFILES)) {
      expect(names(name).includes("select_computer"), name).toBe(profile.env.OMB_COMPUTER_SELECTION === "1");
      expect(names(name).includes("show_widget"), name).toBe(true);
      expect(names(name).includes("show_html"), name).toBe(profile.env.OMB_TOOLS_OFF === undefined);
      expect(names(name).includes("wait_until"), name).toBe(profile.env.OMB_ROOM !== "1");
    }
  });

  it("shows the X and research tools only where research is on, and adds nothing else", () => {
    for (const [name, profile] of Object.entries(PROFILES)) {
      const names = toolsOf(wires[name]!).map((tool) => tool.name);
      for (const tool of RESEARCH_TOOLS) expect(names.includes(tool), `${name}: ${tool}`).toBe(profile.env.OMB_X_RESEARCH === "1" && profile.env.OMB_RESEARCH === "1");
    }
    const switchedOn = Object.keys(PROFILES).filter((name) => name.endsWith("+x"));
    expect(switchedOn).toHaveLength(1);
    for (const name of switchedOn) {
      const without = toolsOf(wires[name.slice(0, -"+x".length)]!).map((tool) => tool.name);
      expect(toolsOf(wires[name]!).map((tool) => tool.name).filter((tool) => !RESEARCH_TOOLS.includes(tool))).toEqual(without);
      // A plan's relay can have X without research: x_search alone, and nothing else changes.
      const xOnly = availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "bot-golden", ...PROFILES[name]!.env, OMB_RESEARCH: "0" })).map((tool) => tool.name);
      expect(xOnly).toEqual(toolsOf(wires[name]!).map((tool) => tool.name).filter((tool) => tool === "x_search" || !RESEARCH_TOOLS.includes(tool)));
    }
  });

  it("is what the catalog module computes in-process, so another front end mounts the same tools", () => {
    for (const [name, profile] of Object.entries(PROFILES)) {
      const tools = availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "bot-golden", ...profile.env }));
      expect(JSON.stringify({ tools }), name).toBe(wires[name]);
    }
  });

  it("writes the trigger fields out once, for every action of the trigger tool", () => {
    type TriggerTool = Tool & { inputSchema: { properties: Record<string, unknown> } };
    const trigger = toolsOf(wires[FULL]!).find((tool) => tool.name === "trigger") as TriggerTool;
    expect(Object.keys(trigger.inputSchema.properties)).toEqual(expect.arrayContaining(["action", "trigger_id", "when", "name", "instructions", "schedule", "filter", "event_config", "run_on", "timeout_minutes", "clear_timeout", "continuity", "overlap", "run_on_startup", "for_bot_id", "bot_ids"]));
    expect(trigger.inputSchema.properties).not.toHaveProperty("changes");
    for (const wire of Object.values(wires)) expect(wire.match(/"every_minutes":/g)).toHaveLength(1);
  });

  it("uses no JSON-Schema keyword a provider conversion is known to drop or mangle", () => {
    for (const [name, wire] of Object.entries(wires)) {
      expect(wire.match(/"(\$ref|\$defs|definitions|oneOf|anyOf|allOf)":/g), name).toBeNull();
    }
  });
});

describe("agents proxy tools/list from the packaged bundle", () => {
  let directory = "";
  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("serves the same bytes with no source tree beside it", async () => {
      // Same esbuild options as scripts/bundle-server.mjs: the proxy runs as its own process from one inlined file.
    directory = realpathSync(mkdtempSync(join(tmpdir(), "omb-agents-proxy-bundle-")));
    await build({
      entryPoints: [PROXY_SOURCE],
      bundle: true,
      platform: "node",
      target: "node20",
      format: "esm",
      outbase: join(HERE, ".."),
      outdir: directory,
      logLevel: "silent",
    });
    const bundled = join(directory, "drivers", "agents-proxy.js");
    expect(existsSync(bundled)).toBe(true);
    expect(readFileSync(bundled, "utf8")).not.toMatch(/from\s+["']\.{1,2}\//);
    expect(await wireForEveryProfile(bundled)).toEqual(wires);
  }, 120_000);
});

describe("agents proxy tools/list wire size", () => {
  it.each(Object.keys(PROFILES).filter((name) => name.endsWith("+mausbot")))("%s adds at most 2% to the same Chief's list", (name) => {
    const without = name.slice(0, -"+mausbot".length);
    const tools = toolsOf(wires[name]!).map((tool) => tool.name);
    expect(tools.slice(-MAUSBOT_TOOLS.length)).toEqual(MAUSBOT_TOOLS);
    expect(tools.slice(0, -MAUSBOT_TOOLS.length)).toEqual(toolsOf(wires[without]!).map((tool) => tool.name));
    expect(bytes(wires[name]!)).toBeLessThanOrEqual(Math.floor(bytes(wires[without]!) * (1 + MAUSBOT_ADDS)));
  });

  it.each(Object.keys(PROFILES))("%s stays within 2% of its budget baseline", (name) => {
    const baseline = BUDGET_BASELINE[name];
    expect(baseline, `${name} has no BUDGET_BASELINE entry`).toBeTypeOf("number");
    const actual = bytes(wires[name]!);
    expect(actual, `${name} grew past its budget (${baseline} + 2%). Trim the catalog, or raise BUDGET_BASELINE on purpose.`)
      .toBeLessThanOrEqual(Math.floor(baseline! * 1.02));
    expect(actual, `${name} shrank by more than 2%. Lower BUDGET_BASELINE to ${actual} so the saving cannot creep back.`)
      .toBeGreaterThanOrEqual(Math.ceil(baseline! * 0.98));
  });
});
