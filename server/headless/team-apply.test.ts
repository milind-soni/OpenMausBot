import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { HeadlessClient } from "./client.ts";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { approvalModeFor } from "../../shared/approval-mode.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { VerbContext } from "./context.ts";
import { Output } from "./output.ts";
import { botPatch, botSkillDirs, reconcile, routinePatch, skillFilePath, teamExportVerb, type ApplyOptions } from "./team-apply.ts";
import { loadTeamFile, type DesiredBot, type DesiredRoutine, type TeamFile } from "./team-file.ts";
import { exportRoutines } from "./team-routines.ts";

type Rec = Record<string, any>;

function workspace(seed: { bots?: Rec[]; groups?: Rec[]; routines?: Rec[]; sections?: string[]; config?: Rec } = {}) {
  const state = {
    bots: (seed.bots ?? []).map((bot) => ({ busy: false, title: "", description: "", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, ...bot })) as Rec[],
    groups: seed.groups ?? [],
    routines: seed.routines ?? [],
    sections: seed.sections ?? [],
    briefs: {} as Record<string, string>,
    skills: {} as Record<string, Record<string, { text: string; enabled: boolean }>>,
    config: seed.config ?? { anthropic: { configured: false, everyClaudeBot: true } },
  };
  const writes: string[] = [];
  let ids = 0;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const json = async (path: string, init: RequestInit = {}): Promise<any> => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== "GET") writes.push(`${method} ${path}`);
    const url = new URL(path, "http://omb");
    const m = url.pathname.split("/").slice(1);
    if (url.pathname === "/api/config") {
      if (method === "PUT") for (const [name, value] of Object.entries(body as Rec)) state.config[name] = { ...state.config[name], configured: true, ...(value.everyClaudeBot !== undefined ? { everyClaudeBot: value.everyClaudeBot } : {}) };
      return state.config;
    }
    if (url.pathname === "/api/bot-defaults") return { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } };
    if (url.pathname === "/api/instances") return { instances: [{ instanceId: "claude", driverKind: "claudeAgent", snapshot: { state: "available" }, capabilities: { effortLevels: ["low", "medium", "high"] },
      models: { default: "claude-sonnet-5", options: [{ id: "claude-sonnet-5" }, { id: "claude-haiku-5", effortLevels: [] }] } }] };
    if (url.pathname === "/api/sidebar-sections") {
      if (method === "POST") state.sections.push(body.name);
      return { sections: state.sections };
    }
    if (url.pathname === "/api/section-context") {
      const section = url.searchParams.get("section")!;
      if (method === "PUT") state.briefs[section] = body.text;
      return { text: state.briefs[section] ?? "" };
    }
    if (url.pathname === "/api/bots" && method === "GET") return { bots: state.bots, groups: state.groups };
    if (url.pathname === "/api/bots" && method === "POST") {
      const bot = { id: `bot-${++ids}`, busy: false, name: body.name, title: body.title ?? "", description: body.description ?? "",
        ...(body.section ? { section: body.section } : {}), modelSelection: body.modelSelection ?? { instanceId: "claude", model: "claude-sonnet-5" } };
      state.bots.push(bot);
      return { bot };
    }
    const bot = state.bots.find((candidate) => candidate.id === m[2]);
    if (m[1] === "bots" && m.length === 3 && method === "PATCH") {
      const { applyToAllThreads: _all, requireAvailableModel: _require, acknowledgePeerScope: _peer, acknowledgeLocalAuto: _local, ...fields } = body;
      Object.assign(bot!, fields);
      if (fields.computer === null) delete bot!.computer;
      return { bot };
    }
    if (m[1] === "bots" && m.length === 3 && method === "DELETE") { state.bots = state.bots.filter((candidate) => candidate !== bot); return { ok: true }; }
    if (m[1] === "bots" && m[3] === "skills" && m.length === 4) {
      return { skills: Object.entries(state.skills[bot!.id] ?? {}).map(([name, skill]) => ({ name, enabled: skill.enabled, sha256: sha(skill.text) })) };
    }
    if (m[1] === "bots" && m[3] === "skills" && m.length === 5) {
      const skills = state.skills[bot!.id] ??= {};
      if (method === "DELETE") delete skills[m[4]!];
      if (method === "PATCH") skills[m[4]!]!.enabled = body.enabled;
      return { text: skills[m[4]!]?.text };
    }
    if (m[1] === "bots" && m[3] === "skill-template") { (state.skills[bot!.id] ??= {})[body.name] = { text: body.text, enabled: body.enabled }; return {}; }
    if (m[1] === "groups" && method === "DELETE") { state.groups = state.groups.filter((group) => group.id !== m[2]); return { ok: true }; }
    if (url.pathname === "/api/routines" && method === "GET") return { routines: state.routines };
    if (url.pathname === "/api/routines" && method === "POST") {
      const routine = { id: `routine-${++ids}`, target: "bot", runOn: "maus", enabled: true, ...body };
      if (routine.overlap === "skip") delete routine.overlap;
      if (!routine.sameConversation) delete routine.sameConversation;
      state.routines.push(routine);
      return { routine };
    }
    if (m[1] === "routines" && m.length === 3 && method === "PATCH") {
      const routine = state.routines.find((candidate) => candidate.id === m[2]);
      Object.assign(routine!, body);
      if (routine!.overlap === "skip") delete routine!.overlap;
      if (!routine!.sameConversation) delete routine!.sameConversation;
      return { routine };
    }
    if (m[1] === "routines" && m.length === 3 && method === "DELETE") {
      state.routines = state.routines.filter((routine) => routine.id !== m[2]);
      return { ok: true };
    }
    throw new Error(`no route for ${method} ${path}`);
  };
  const client: HeadlessClient = {
    baseUrl: "http://omb", explicit: true, identity: { kind: "none" }, json, raw: async () => { throw new Error("no raw reads here"); },
    tool: async (name, args: Rec) => {
      writes.push(`tool ${name}`);
      if (name === "create_channel") state.groups.push({ id: `room-${++ids}`, name: args.name, memberIds: args.member_ids, section: args.section,
        bulletin: args.bulletin ?? "", defaultResponder: args.default_responder ? { kind: args.default_responder.kind, botId: args.default_responder.bot_id } : { kind: "member", botId: args.member_ids[0] } });
      if (name === "update_channel") Object.assign(state.groups.find((group) => group.id === args.channel_id)!, { ...(args.member_ids ? { memberIds: args.member_ids } : {}),
        ...(args.bulletin !== undefined ? { bulletin: args.bulletin } : {}), ...(args.section ? { section: args.section } : {}) });
      return {};
    },
  };
  return { state, writes, client };
}

const lead: DesiredBot = {
  name: "Room Lead", team: "Launch Room", chief: true, manages: [], title: "Launch rehearsal lead", soul: "Lead the rehearsal.\n",
  model: { instanceId: "claude", model: "claude-sonnet-5" }, approval: "full", computer: "off", cwd: "/work/room", tools: { deny: [] },
  skills: [{ name: "launch-report", description: "Write it.", text: "---\nname: launch-report\ndescription: Write it.\n---\nBody\n", enabled: true, file: "skills/launch-report/SKILL.md" }],
};
const priya: DesiredBot = { name: "Priya", team: "Launch Room", manages: [], title: "Skeptical buyer", approval: "full", computer: "browser",
  browser: { enabled: true, profile: "guest" }, tools: { deny: ["mcp:mail:*"] }, skills: [] };
const file = (patch: Partial<TeamFile> = {}): TeamFile => ({
  path: "/files/launch-room.yaml", engines: [], warnings: [],
  teams: [{ name: "Launch Room", brief: "We rehearse a launch.", prune: true }],
  bots: [lead, priya], rooms: [{ name: "Rehearsal", team: "Launch Room", members: ["Room Lead", "Priya"], brief: "The room.", responder: "Room Lead" }],
  routines: [],
  ...patch,
});
const options = (patch: Partial<ApplyOptions> = {}): ApplyOptions => ({ apply: true, prune: false, rotateSecrets: false, waitIdleMs: 0, env: {}, ...patch });

describe("team apply", () => {
  it("plans without writing, applies what it planned, and then has nothing left to do", async () => {
    const { client, writes, state } = workspace();
    const plan = await reconcile(client, file(), options({ apply: false }));
    expect(plan.lines).toEqual([
      'team "Launch Room": create · brief set (1 line)',
      'bot "Room Lead": create (Chief of Launch Room · claude/claude-sonnet-5 · Full access · computer off)',
      'bot "Priya": create (team Launch Room · Full access · computer browser)',
      'room "Rehearsal": create (2 members, team Launch Room)',
    ]);
    expect(plan).toMatchObject({ created: 4, changed: 0, deleted: 0, writes: 0 });
    expect(writes).toEqual([]);

    const applied = await reconcile(client, file(), options());
    expect(applied.lines).toEqual(plan.lines);
    expect(writes).toEqual([
      "POST /api/sidebar-sections", "PUT /api/section-context?section=Launch%20Room",
      "POST /api/bots", "PATCH /api/bots/bot-1", "POST /api/bots", "PATCH /api/bots/bot-2",
      "POST /api/bots/bot-1/skill-template", "PATCH /api/bots/bot-1", "tool create_channel",
    ]);
    expect(state.bots.find((bot) => bot.name === "Priya")).toMatchObject({ section: "Launch Room", computer: "browser",
      browserProfile: "guest", toolScope: { deny: ["mcp:mail:*"] } });
    expect(approvalModeFor(state.bots.find((bot) => bot.name === "Priya")!)).toBe("full");
    expect(state.bots.find((bot) => bot.name === "Room Lead")).toMatchObject({ chiefOfStaff: true, managedSections: [], soul: "Lead the rehearsal.", cwd: "/work/room" });

    writes.length = 0;
    const second = await reconcile(client, file(), options());
    expect(second).toMatchObject({ lines: [], created: 0, changed: 0, deleted: 0, writes: 0 });
    expect(writes).toEqual([]);
  });

  it("changes only what differs, with the words for it", async () => {
    const { client, writes } = workspace();
    await reconcile(client, file(), options());
    writes.length = 0;
    const changed = file({ bots: [{ ...lead, soul: "Lead the rehearsal.\nWrite report.md.\n" }, { ...priya, title: "Careful buyer", approval: "auto" }] });
    const result = await reconcile(client, changed, options());
    expect(result.lines).toEqual([
      'bot "Room Lead": update soul 1 line changed',
      'bot "Priya": update title "Skeptical buyer" → "Careful buyer"; approval Full access → Auto',
    ]);
    expect(writes).toEqual(["PATCH /api/bots/bot-1", "PATCH /api/bots/bot-2"]);
  });

  it("keeps bots and rooms the file leaves out, and deletes them only with --prune in a team marked prune", async () => {
    const { client, writes, state } = workspace();
    await reconcile(client, file(), options());
    state.bots.push({ id: "old", name: "Old visitor", section: "Launch Room", busy: false });
    writes.length = 0;
    const kept = await reconcile(client, file(), options());
    expect(kept.lines).toEqual(['bot "Old visitor": not in file (kept; --prune deletes it)']);
    expect(writes).toEqual([]);
    const unmarked = await reconcile(client, file({ teams: [{ name: "Launch Room", prune: false }] }), options({ prune: true }));
    expect(unmarked.lines).toEqual(['bot "Old visitor": not in file (kept)']);
    const pruned = await reconcile(client, file(), options({ prune: true }));
    expect(pruned.lines).toEqual(['bot "Old visitor": delete (not in file)']);
    expect(writes).toEqual(["DELETE /api/bots/old"]);
  });

  it("replaces a skill whose SKILL.md changed and turns one on or off, keeping skills the file does not list", async () => {
    const { client, writes, state } = workspace();
    await reconcile(client, file(), options());
    state.skills["bot-1"]!["own-skill"] = { text: "mine", enabled: true };
    writes.length = 0;
    const edited = { ...lead.skills[0]!, text: `${lead.skills[0]!.text}More.\n` };
    expect((await reconcile(client, file({ bots: [{ ...lead, skills: [edited] }, priya] }), options())).lines)
      .toEqual(['skill "launch-report" for "Room Lead": replace with skills/launch-report/SKILL.md']);
    expect(writes).toEqual(["DELETE /api/bots/bot-1/skills/launch-report", "POST /api/bots/bot-1/skill-template"]);
    writes.length = 0;
    expect((await reconcile(client, file({ bots: [{ ...lead, skills: [{ ...edited, enabled: false }] }, priya] }), options())).lines)
      .toEqual(['skill "launch-report" for "Room Lead": turn off']);
    expect(writes).toEqual(["PATCH /api/bots/bot-1/skills/launch-report"]);
    expect(state.skills["bot-1"]!["own-skill"]).toEqual({ text: "mine", enabled: true });
  });

  it("writes an engine key only when none is set (or to rotate it), and never says it", async () => {
    const engine = { kind: "claude", key: { env: "ANTHROPIC_API_KEY" } };
    const env = { ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdefghij" };
    const { client, writes } = workspace();
    const first = await reconcile(client, file({ engines: [engine] }), options({ env }));
    expect(first.lines[0]).toBe("engine claude: key «redacted 32 chars»");
    expect(JSON.stringify(first)).not.toContain("sk-ant-test");
    expect(writes[0]).toBe("PUT /api/config");
    writes.length = 0;
    expect((await reconcile(client, file({ engines: [engine] }), options({ env: {} }))).lines).toEqual([]);
    expect(writes).toEqual([]);
    expect((await reconcile(client, file({ engines: [engine] }), options({ env, rotateSecrets: true }))).lines[0]).toMatch(/^engine claude: key «redacted 32 chars»/);
    await expect(reconcile(client, file({ engines: [engine] }), options({ env: {}, rotateSecrets: true }))).rejects.toThrow("ANTHROPIC_API_KEY is not set");
  });

  it("keeps a base URL given as a secret out of the plan, and reads it only when the key is written", async () => {
    const engine = { kind: "claude", key: { env: "ANTHROPIC_API_KEY" }, baseUrl: { env: "ANTHROPIC_BASE_URL" } };
    const env = { ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdefghij", ANTHROPIC_BASE_URL: "https://gw.example.com/v1/team-7f3a9c" };
    const { client } = workspace();
    const first = await reconcile(client, file({ engines: [engine] }), options({ env }));
    expect(first.lines[0]).toBe("engine claude: key «redacted 32 chars» · base URL set");
    expect(JSON.stringify(first)).not.toContain("team-7f3a9c");
    const again = await reconcile(client, file({ engines: [engine] }), options({ env: {} }));
    expect(again.lines).toEqual(["engine claude: its key is already set and the server does not show its base URL, so the file's was not compared (--rotate-secrets writes both)"]);
    expect(again).toMatchObject({ created: 0, changed: 0, writes: 0 });
  });

  it("of two bots with the file's name, changes the one in the file's team, never the other team's", async () => {
    // someone else's Priya, in Sales, listed before the team's own
    const { client, writes, state } = workspace({ sections: ["Sales", "Launch Room"], bots: [
      { id: "sales-priya", name: "Priya", section: "Sales", title: "Account manager", soul: "Sell." },
      { id: "room-priya", name: "Priya", section: "Launch Room", title: "Buyer", approvalMode: "ask" }] });
    const applied = await reconcile(client, file(), options());
    expect(applied.lines).toContain('bot "Priya": update title "Buyer" → "Skeptical buyer"; approval Ask → Full access; computer auto → browser; browser profile its own → guest; tools changed');
    expect(state.bots.find((bot) => bot.id === "sales-priya")).toEqual({ id: "sales-priya", name: "Priya", section: "Sales", title: "Account manager", soul: "Sell.",
      busy: false, description: "", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    expect(state.bots.find((bot) => bot.id === "room-priya")).toMatchObject({ title: "Skeptical buyer", approvalMode: "full" });
    writes.length = 0;
    expect(await reconcile(client, file(), options())).toMatchObject({ lines: [], writes: 0 });
  });

  it("refuses a rename onto a name another bot has, before anything is written", async () => {
    const { client, writes } = workspace({ sections: ["Launch Room"], bots: [
      { id: "m1", name: "Marcus", section: "Launch Room" }, { id: "m2", name: "Marcus Lee", section: "Launch Room" }] });
    const renamed = file({ bots: [lead, priya, { name: "Marcus Lee", was: "Marcus", team: "Launch Room", manages: [], skills: [] }] });
    await expect(reconcile(client, renamed, options({ apply: false }))).rejects.toThrow('bot "Marcus Lee": both "Marcus" (its was:) and "Marcus Lee" exist');
    expect(writes).toEqual([]);
  });

  it("names a room member that is neither in the workspace nor in the file before anything is written", async () => {
    const { client, writes } = workspace();
    const stray = file({ rooms: [{ name: "Rehearsal", members: ["Room Lead", "Nobody"] }] });
    await expect(reconcile(client, stray, options({ apply: false }))).rejects.toThrow('room "Rehearsal": no bot named "Nobody"');
    expect(writes).toEqual([]);
  });

  it("waits for a busy bot, then reports it unchanged", async () => {
    const { client, state } = workspace();
    await reconcile(client, file(), options());
    state.bots.find((bot) => bot.name === "Priya")!.busy = true;
    await expect(reconcile(client, file({ bots: [lead, { ...priya, title: "Changed" }] }), options({ waitIdleMs: 0 })))
      .rejects.toThrow('"Priya" is still working after 0s, so it was not changed');
  });

  it("refuses a tool selection the bot's engine cannot hold, before anything is written", async () => {
    const { client, writes } = workspace();
    for (const visitor of [{ ...priya, tools: { deny: ["native:*"] } }, { ...priya, model: { instanceId: "claude", model: "claude-haiku-5" }, tools: { allow: ["native:read"] } }]) {
      await expect(reconcile(client, file({ bots: [lead, visitor] }), options({ apply: false })))
        .rejects.toThrow('bot "Priya": claudeAgent: this engine excludes native tools by name only');
    }
    expect(writes).toEqual([]);
    expect((await reconcile(client, file(), options({ apply: false }))).created).toBe(4);
  });

  it("refuses an engine or model the server does not have", async () => {
    const { client } = workspace();
    await expect(reconcile(client, file({ bots: [{ ...priya, model: { instanceId: "codex", model: "gpt-6" } }] }), options({ apply: false })))
      .rejects.toThrow('bot "Priya": no engine "codex" here');
    await expect(reconcile(client, file({ bots: [{ ...priya, model: { instanceId: "claude", model: "claude-opus-9" } }] }), options({ apply: false })))
      .rejects.toThrow('claude offers no model "claude-opus-9"');
  });

  it("lists every effort the engine does not offer before changing any bot", async () => {
    const { client, writes } = workspace();
    const bots = [{ ...lead, effort: "max" as const }, { ...priya, model: { instanceId: "claude", model: "claude-haiku-5" }, effort: "medium" as const }];
    for (const apply of [false, true]) {
      writes.length = 0;
      await expect(reconcile(client, file({ bots, rooms: [] }), options({ apply })))
        .rejects.toThrow('bot "Room Lead": claude/claude-sonnet-5 offers no effort "max" (try low, medium, high)\n'
          + 'bot "Priya": claude/claude-haiku-5 offers no effort "medium" (leave effort out)');
      expect(writes.filter((write) => write.includes("/api/bots"))).toEqual([]);
    }
    await expect(reconcile(client, file({ bots: [{ ...lead, effort: "high" }], rooms: [] }), options({ apply: false }))).resolves.toBeDefined();
  });

  it("creates cron routines paused by default, updates changed fields, renames via was:, and prunes only with --prune", async () => {
    const triage: DesiredRoutine = {
      name: "Weekly triage",
      bot: "Room Lead",
      schedule: { type: "cron", expression: "45 8 * * 3", timeZone: "Europe/Madrid" },
      prompt: "Run inbox triage.\n",
    };
    const { client, writes, state } = workspace();
    const plan = await reconcile(client, file({ routines: [triage] }), options({ apply: false }));
    expect(plan.lines).toContain('routine "Weekly triage" for "Room Lead": create (45 8 * * 3 Europe/Madrid, paused)');
    expect(writes).toEqual([]);

    await reconcile(client, file({ routines: [triage] }), options());
    expect(state.routines).toHaveLength(1);
    expect(state.routines[0]).toMatchObject({
      name: "Weekly triage", target: "bot", botId: "bot-1", enabled: false, prompt: "Run inbox triage.",
      schedule: { type: "cron", expression: "45 8 * * 3", timeZone: "Europe/Madrid" },
    });

    // Idempotent second apply
    writes.length = 0;
    expect(await reconcile(client, file({ routines: [triage] }), options())).toMatchObject({ lines: [], created: 0, changed: 0, deleted: 0, writes: 0 });

    // Turning it on externally is preserved when the file omits `enabled`
    state.routines[0]!.enabled = true;
    writes.length = 0;
    expect(await reconcile(client, file({ routines: [triage] }), options())).toMatchObject({ lines: [], writes: 0 });

    // Rename + field updates
    const updated: DesiredRoutine = {
      ...triage, name: "Wednesday triage", was: "Weekly triage",
      schedule: { type: "cron", expression: "0 9 * * 3", timeZone: "Europe/Madrid" },
      prompt: "Run inbox triage.\nInclude active 3.\n", enabled: false, overlap: "queue", sameConversation: true, timeoutMinutes: 20,
    };
    const renamed = await reconcile(client, file({ routines: [updated] }), options());
    expect(renamed.lines).toEqual([
      'routine "Wednesday triage" for "Room Lead": update renamed from "Weekly triage"; prompt 1 line changed; schedule → 0 9 * * 3 (Europe/Madrid); turn off; overlap skip → queue; same conversation on; timeout default → 20m',
    ]);
    expect(writes).toEqual([`PATCH /api/routines/${state.routines[0]!.id}`]);

    // Unlisted routine kept by default, deleted with --prune in a prune: true team
    writes.length = 0;
    expect((await reconcile(client, file({ routines: [] }), options())).lines).toEqual([
      'routine "Wednesday triage" for "Room Lead": not in file (kept; --prune deletes it)',
    ]);
    expect(writes).toEqual([]);
    const pruned = await reconcile(client, file({ routines: [] }), options({ prune: true }));
    expect(pruned.lines).toEqual(['routine "Wednesday triage" for "Room Lead": delete (not in file)']);
    expect(state.routines).toEqual([]);
  });

  it("refuses a routine whose bot does not exist, or whose was: collides with an existing routine", async () => {
    const { client, writes } = workspace({
      sections: ["Launch Room"],
      bots: [{ id: "b1", name: "Room Lead", section: "Launch Room" }],
      routines: [
        { id: "r1", target: "bot", botId: "b1", name: "Old", prompt: "a", enabled: false, schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" } },
        { id: "r2", target: "bot", botId: "b1", name: "New", prompt: "b", enabled: false, schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" } },
      ],
    });
    const missingBot: DesiredRoutine = { name: "Ping", bot: "Nobody", schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" }, prompt: "Hi" };
    await expect(reconcile(client, file({ bots: [lead], rooms: [], routines: [missingBot] }), options({ apply: false })))
      .rejects.toThrow('routine "Ping": no bot named "Nobody"');
    const collide: DesiredRoutine = { name: "New", was: "Old", bot: "Room Lead", schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" }, prompt: "Hi" };
    await expect(reconcile(client, file({ bots: [lead], rooms: [], routines: [collide] }), options({ apply: false })))
      .rejects.toThrow('routine "New" for "Room Lead": both "Old" (its was:) and "New" exist');
    const duplicateClaim: DesiredRoutine[] = [
      { name: "Renamed A", was: "Old", bot: "Room Lead", schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" }, prompt: "a" },
      { name: "Renamed B", was: "Old", bot: "Room Lead", schedule: { type: "cron", expression: "0 10 * * *", timeZone: "UTC" }, prompt: "b" },
    ];
    await expect(reconcile(client, file({ bots: [lead], rooms: [], routines: duplicateClaim }), options({ apply: false })))
      .rejects.toThrow('routine "Renamed B" for "Room Lead": matches the same existing routine "Old" as "Renamed A"');
    expect(writes).toEqual([]);
  });

  it("plans routine pruning using a bot's target team when moving into a prune: true team, and rejects routines targeting a pruned bot", async () => {
    const { client, writes } = workspace({
      sections: ["Old Team", "Launch Room"],
      bots: [
        { id: "b1", name: "Room Lead", section: "Old Team" },
        { id: "b2", name: "Doomed Bot", section: "Launch Room" },
      ],
      routines: [
        { id: "r1", target: "bot", botId: "b1", name: "Legacy check", prompt: "a", enabled: false, schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" } },
      ],
    });
    const plan = await reconcile(client, file({ bots: [lead], rooms: [], routines: [] }), options({ apply: false, prune: true }));
    expect(plan.lines).toContain('routine "Legacy check" for "Room Lead": delete (not in file)');
    expect(writes).toEqual([]);

    const onDoomed: DesiredRoutine = { name: "Ping", bot: "Doomed Bot", schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" }, prompt: "Hi" };
    await expect(reconcile(client, file({ bots: [lead], rooms: [], routines: [onDoomed] }), options({ apply: false, prune: true })))
      .rejects.toThrow('routine "Ping": bot "Doomed Bot" is scheduled for deletion by --prune');
    expect(writes).toEqual([]);
  });

  const cron = { type: "cron", expression: "0 9 * * *", timeZone: "UTC" } as const;
  const withMixedRoutines = async () => {
    const room = workspace();
    await reconcile(room.client, file(), options());
    const botId = room.state.bots.find((bot) => bot.name === "Room Lead")!.id;
    room.state.routines.push(
      { id: "r-plain", target: "bot", botId, name: "Plain", prompt: "a", enabled: false, schedule: cron },
      { id: "r-dup", target: "bot", botId, name: "plain", prompt: "a2", enabled: false, schedule: cron },
      { id: "r-stale", target: "bot", botId, name: "Stale", prompt: "e", enabled: false, schedule: cron },
      { id: "r-script", target: "bot", botId, name: "Scripted", prompt: "b", enabled: false, schedule: cron, script: { file: "run.mjs" } },
      { id: "r-check", target: "bot", botId, name: "Checked", prompt: "c", enabled: false, schedule: cron, checks: [{ kind: "url" }] },
      { id: "r-interval", target: "bot", botId, name: "Hourly", prompt: "d", enabled: false, schedule: { type: "interval", everyMinutes: 60 } },
    );
    room.writes.length = 0;
    return { ...room, botId };
  };

  it.each(["Scripted", "Checked", "Hourly"])("refuses to adopt %s as a plain cron routine", async (name) => {
    const { client, writes } = await withMixedRoutines();
    const first = { name: "Another", bot: "Room Lead", prompt: "Hello", schedule: cron } as const;
    for (const target of [{ name }, { name: "Renamed", was: name }]) {
      const team = file({ routines: [first, { ...first, ...target, enabled: true }] });
      for (const apply of [false, true]) {
        await expect(reconcile(client, team, options({ apply, prune: true }))).rejects.toThrow("cannot manage");
        expect(writes).toEqual([]);
      }
    }
  });

  it("matches the cron routine that export picked even if a script has its name", async () => {
    const { client, writes, state } = await withMixedRoutines();
    state.routines.unshift({ ...state.routines.find(r => r.id === "r-script"), id: "other", name: "Stale" });
    await reconcile(client, file({ routines: [{ name: "Stale", bot: "Room Lead", prompt: "New", schedule: cron }] }), options());
    expect(writes).toEqual(["PATCH /api/routines/r-stale"]);
  });

  it("still updates a cron routine whose extra settings export cannot hold", async () => {
    const { client, writes, state } = await withMixedRoutines();
    Object.assign(state.routines.find((routine) => routine.id === "r-stale")!, { modelSelection: { instanceId: "claude", model: "m" } });
    await reconcile(client, file({ routines: [{ name: "Stale", bot: "Room Lead", prompt: "New", schedule: cron }] }), options());
    expect(writes).toEqual(["PATCH /api/routines/r-stale"]);
  });

  it("prefers the routine export would pick among same-name cron routines", async () => {
    const { client, writes, state } = await withMixedRoutines();
    const stale = state.routines.find((routine) => routine.id === "r-stale")!;
    state.routines.unshift({ ...stale, id: "r-tuned", modelSelection: { instanceId: "claude", model: "m" } });
    await reconcile(client, file({ routines: [{ name: "Stale", bot: "Room Lead", prompt: "New", schedule: cron }] }), options());
    expect(writes).toEqual(["PATCH /api/routines/r-stale"]);
  });

  it("leaves every routine alone, even with --prune, when the file has no routines: key", async () => {
    const { client, writes, state } = await withMixedRoutines();
    const plan = await reconcile(client, file({ routines: undefined }), options({ prune: true }));
    expect(plan.lines).toEqual([]);
    expect(writes).toEqual([]);
    expect(state.routines.map((routine) => routine.id)).toEqual(["r-plain", "r-dup", "r-stale", "r-script", "r-check", "r-interval"]);
  });

  it("exports an opt-out from continuity even when runs share a conversation", async () => {
    const { state, botId } = await withMixedRoutines();
    const plain = state.routines.find((routine) => routine.id === "r-plain")!;
    const exported = exportRoutines([{ ...plain, sameConversation: true, continuity: false }], [{ id: botId, name: "Room Lead" }], (text) => text, []);
    expect(exported[0]).toMatchObject({ sameConversation: true, continuity: false });
    const separate = exportRoutines([{ ...plain, sameConversation: false, continuity: true }], [{ id: botId, name: "Room Lead" }], (text) => text, []);
    expect(separate[0]).toMatchObject({ sameConversation: false, continuity: true });
  });

  it("prunes only routines a team file can hold: never the duplicate, script, check or non-cron ones export skips", async () => {
    const { client, state, botId } = await withMixedRoutines();
    const skipped: string[] = [];
    expect(exportRoutines(state.routines, [{ id: botId, name: "Room Lead" }], (text) => text, skipped).map((routine) => routine.name)).toEqual(["Plain", "Stale"]);
    expect(skipped).toHaveLength(4);

    const plain: DesiredRoutine = { name: "Plain", bot: "Room Lead", schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" }, prompt: "a" };
    const pruned = await reconcile(client, file({ routines: [plain] }), options({ prune: true }));
    expect(pruned.lines).toEqual(['routine "Stale" for "Room Lead": delete (not in file)']);
    expect(state.routines.map((routine) => routine.id)).toEqual(["r-plain", "r-dup", "r-script", "r-check", "r-interval"]);
  });
});

describe("routinePatch", () => {
  const existing = {
    id: "r1", target: "bot", botId: "b1", name: "Weekly triage", prompt: "Run triage.", enabled: true, runOn: "maus",
    schedule: { type: "cron", expression: "45 8 * * 3", timeZone: "Europe/Madrid" },
  };
  const base: DesiredRoutine = {
    name: "Weekly triage", bot: "Room Lead", prompt: "Run triage.\n",
    schedule: { type: "cron", expression: "45 8 * * 3", timeZone: "Europe/Madrid" },
  };

  it("finds nothing to change when fields match and leaves omitted optional fields untouched", () => {
    expect(routinePatch(base, existing)).toEqual({ patch: {}, changes: [] });
    expect(routinePatch({ ...base, overlap: "skip", sameConversation: false, runOn: "maus" }, existing)).toEqual({ patch: {}, changes: [] });
    expect(routinePatch({ ...base, prompt: undefined }, existing)).toEqual({ patch: {}, changes: [] });
  });
});

describe("botPatch", () => {
  const echo = { id: "b1", name: "Priya", section: "Launch Room", title: "Skeptical buyer", description: "", approvalMode: "full",
    computer: "browser", browserProfile: "guest", toolScope: { deny: ["native:Bash", "native:Write"] }, modelSelection: { instanceId: "claude", model: "claude-sonnet-5", effort: "high" } };

  const same: DesiredBot = { ...priya, tools: { deny: ["native:Write", "native:Bash"] } };

  it("finds nothing to change when the echo already matches, whatever the order of tool selectors", () => {
    expect(botPatch({ ...same, model: { instanceId: "claude", model: "claude-sonnet-5" } }, echo, "Launch Room")).toEqual({ patch: {}, changes: [] });
    expect(botPatch(priya, echo, "Launch Room")).toEqual({ patch: { toolScope: { deny: ["mcp:mail:*"] } }, changes: ["tools changed"] });
  });

  it("reads every way of selecting every tool as the same, and clears a selection to get there", () => {
    const everything: DesiredBot = { ...same, tools: null };
    expect(botPatch(everything, { ...echo, toolScope: undefined }, "Launch Room")).toEqual({ patch: {}, changes: [] });
    expect(botPatch(everything, { ...echo, toolScope: { deny: [] } }, "Launch Room")).toEqual({ patch: {}, changes: [] });
    expect(botPatch(everything, echo, "Launch Room")).toEqual({ patch: { toolScope: null }, changes: ["tools: every tool"] });
    expect(botPatch({ ...same, tools: { allow: [] } }, { ...echo, toolScope: undefined }, "Launch Room").patch).toEqual({ toolScope: { allow: [] } });
  });

  it("sets, changes and clears a bot's cards, and leaves them alone when the file says nothing or they are already there", () => {
    const cards = [{ title: "What's pending?", hint: "The task list", start: "What's pending?" }, { title: "Show the list", start: "Show the list" }];
    const withCards = (starters?: DesiredBot["starters"]): DesiredBot => ({ ...same, starters });
    expect(botPatch(withCards(cards), echo, "Launch Room")).toEqual({ patch: { starters: cards }, changes: ["starters set (2 cards)"] });
    expect(botPatch(withCards([{ title: "Show the list", start: "Show the list" }]), { ...echo, starters: cards }, "Launch Room")).toEqual({ patch: { starters: [{ title: "Show the list", start: "Show the list" }] }, changes: ["starters set (1 card)"] });
    expect(botPatch(withCards([]), { ...echo, starters: cards }, "Launch Room")).toEqual({ patch: { starters: [] }, changes: ["starters cleared"] });
    // Whatever order the server wrote a card's keys in, the same cards are the same.
    expect(botPatch(withCards(cards), { ...echo, starters: [{ start: "What's pending?", hint: "The task list", title: "What's pending?" }, { start: "Show the list", title: "Show the list" }] }, "Launch Room"))
      .toEqual({ patch: {}, changes: [] });
    expect(botPatch(withCards([]), { ...echo }, "Launch Room")).toEqual({ patch: {}, changes: [] });
    expect(botPatch(withCards(), { ...echo, starters: cards }, "Launch Room")).toEqual({ patch: {}, changes: [] });
  });

  it("sends Auto on this computer's confirmation whenever the change leaves the bot there, and only then", () => {
    expect(botPatch({ ...same, computer: "local", approval: "auto" }, echo, "Launch Room").patch).toMatchObject({
      computer: "local", approvalMode: "auto", applyToAllThreads: true, acknowledgeLocalAuto: true });
    expect(botPatch({ ...same, computer: "local" }, echo, "Launch Room").patch).not.toHaveProperty("acknowledgeLocalAuto");
    expect(botPatch({ ...same, approval: "auto", computer: undefined }, { ...echo, computer: "local" }, "Launch Room").patch)
      .toEqual({ approvalMode: "auto", applyToAllThreads: true, acknowledgeLocalAuto: true });
    expect(botPatch({ ...same, approval: undefined, computer: "local" }, { ...echo, approvalMode: "auto" }, "Launch Room").patch)
      .toEqual({ computer: "local", acknowledgeLocalAuto: true });
    expect(botPatch({ ...same, approval: "auto" }, echo, "Launch Room").patch).not.toHaveProperty("acknowledgeLocalAuto");
  });

  it("changes the model, keeps an effort the file does not name, and moves a bot to Auto computer with null", () => {
    expect(botPatch({ ...same, model: { instanceId: "claude", model: "claude-haiku-5" } }, echo, "Launch Room")).toEqual({
      patch: { modelSelection: { instanceId: "claude", model: "claude-haiku-5", effort: "high" }, requireAvailableModel: true },
      changes: ["model claude/claude-sonnet-5 (high) → claude/claude-haiku-5 (high)"] });
    expect(botPatch({ ...same, model: { instanceId: "codex", model: "gpt-6" } }, echo, "Launch Room").patch.modelSelection).toEqual({ instanceId: "codex", model: "gpt-6" });
    expect(botPatch({ ...same, effort: "low" }, echo, "Launch Room").patch.modelSelection).toEqual({ instanceId: "claude", model: "claude-sonnet-5", effort: "low" });
    expect(botPatch({ ...same, computer: "auto" }, echo, "Launch Room")).toEqual({ patch: { computer: null }, changes: ["computer browser → auto"] });
  });
});

const exportContext = (client: HeadlessClient, out: string) => ({
  verb: "team export", flags: { out }, positionals: [], env: {}, io: { out: () => undefined, err: () => undefined, readStdin: async () => "" },
  output: new Output({ out: () => undefined, err: () => undefined, readStdin: async () => "" }, {}), client: async () => client,
  signal: new AbortController().signal, defaultWaitMs: 1_000, botShell: false, saved: null, interactive: false, confirm: async () => false, openBrowser: async () => false,
} as VerbContext);

const failingSkillDetail = (client: HeadlessClient, statuses: Record<string, number>): HeadlessClient => ({
  ...client,
  json: async (path, init) => {
    if ((init?.method ?? "GET") === "GET") {
      for (const [name, status] of Object.entries(statuses)) {
        if (path === `/api/bots/bot-1/skills/${encodeURIComponent(name)}`) {
          throw Object.assign(new Error(`OpenMausBot API error (${status}): ${JSON.stringify({ error: status === 404 ? "no such skill" : "server error" })}`), { status });
        }
      }
    }
    return client.json(path, init);
  },
});

describe("team export", () => {
  it("names a skill's file with /, so a file exported on Windows applies on Linux", () => {
    expect(skillFilePath("room-lead", "launch-report")).toBe("skills/room-lead/launch-report/SKILL.md");
  });

  it.each(["yaml", "json", "JSON"])("keeps each bot's skill files when a %s export is read back", async (extension) => {
    expect(botSkillDirs(["Room Lead", "!!!", "Room-Lead", "Room Lead 2"])).toEqual(["room-lead", "bot", "room-lead-2", "room-lead-2-2"]);
    const skill = (body: string) => `---\nname: common\ndescription: Shared.\n---\n${body}\n`;
    const { client, state } = workspace({ bots: [{ id: "bot-a", name: "Dev A" }, { id: "bot-b", name: "Dev-A" }, { id: "bot-c", name: "Dev A 2" }] });
    state.skills["bot-a"] = { common: { text: skill("first"), enabled: true } };
    state.skills["bot-b"] = { common: { text: skill("second"), enabled: true } };
    state.skills["bot-c"] = { common: { text: skill("third"), enabled: true } };
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-"));
    try {
      const out = join(dir, `team.${extension}`);
      const ctx = { verb: "team export", flags: { out }, positionals: [], env: {}, io: { out: () => undefined, err: () => undefined, readStdin: async () => "" },
        output: new Output({ out: () => undefined, err: () => undefined, readStdin: async () => "" }, {}), client: async () => client,
        signal: new AbortController().signal, defaultWaitMs: 1_000, botShell: false, saved: null, interactive: false, confirm: async () => false, openBrowser: async () => false } as VerbContext;
      await teamExportVerb(ctx);
      if (extension === "yaml") expect(readFileSync(out, "utf8")).toMatch(/^# Written by openmausbot team export/);
      const back = loadTeamFile(out);
      expect(back.bots.map((bot) => [bot.name, bot.skills.map((s) => s.text.trim().split("\n").at(-1))])).toEqual([
        ["Dev A", ["first"]], ["Dev-A", ["second"]], ["Dev A 2", ["third"]],
      ]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it.each(["yaml", "json", "JSON"])("redacts secrets in a %s export and leaves them unchanged when applied", async (extension) => {
    const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const { client, writes, state } = workspace();
    await reconcile(client, file(), options());
    state.bots.find((bot) => bot.name === "Room Lead")!.soul = `Lead the rehearsal. Pay with ${KEY}.`;
    state.briefs["Launch Room"] = `We rehearse a launch. The staging key is ${KEY}.`;
    state.skills["bot-1"]!["launch-report"]!.text = `---\nname: launch-report\ndescription: Write it.\n---\nUpload with ${KEY}\n`;
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-"));
    try {
      const out = join(dir, `team.${extension}`);
      const ctx = { verb: "team export", flags: { out }, positionals: [], env: {}, io: { out: () => undefined, err: () => undefined, readStdin: async () => "" },
        output: new Output({ out: () => undefined, err: () => undefined, readStdin: async () => "" }, {}), client: async () => client,
        signal: new AbortController().signal, defaultWaitMs: 1_000, botShell: false, saved: null, interactive: false, confirm: async () => false, openBrowser: async () => false } as VerbContext;
      const exported = await teamExportVerb(ctx);
      expect((exported.result as Rec).redacted).toEqual(['team "Launch Room" brief', 'bot "Room Lead" soul', 'bot "Room Lead" skill launch-report']);
      const written = [readFileSync(out, "utf8"), readFileSync(join(dir, "skills/room-lead/launch-report/SKILL.md"), "utf8")].join("\n");
      expect(written).not.toContain(KEY);
      expect(written).toContain("«redacted");
      const back = loadTeamFile(out);
      expect(back.bots.find((bot) => bot.name === "Room Lead")).not.toHaveProperty("soul");
      expect(back.bots.find((bot) => bot.name === "Room Lead")!.skills).toEqual([]);
      expect(back.teams[0]).not.toHaveProperty("brief");
      expect(back.warnings).toEqual(expect.arrayContaining(['bot "Room Lead": its soul has a secret taken out («redacted …»), so it is left as it is']));
      writes.length = 0;
      expect(await reconcile(client, back, options())).toMatchObject({ created: 0, changed: 0, deleted: 0, writes: 0 });
      expect(state.bots.find((bot) => bot.name === "Room Lead")!.soul).toContain(KEY);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("writes a bot's cards into the file, with a key in one taken out, and applying that file leaves the server's cards alone", async () => {
    const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const { client, writes, state } = workspace();
    await reconcile(client, file(), options());
    const lead = state.bots.find((bot) => bot.name === "Room Lead")!;
    const cards = [{ title: "What's pending?", hint: "The task list", start: "What's pending?" }, { title: "Check the key", start: `Check ${KEY}` }];
    lead.starters = cards;
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-cards-"));
    try {
      const out = join(dir, "team.yaml");
      const exported = await teamExportVerb(exportContext(client, out));
      expect((exported.result as Rec).redacted).toEqual(['bot "Room Lead" card 2 start']);
      expect(readFileSync(out, "utf8")).not.toContain(KEY);
      const back = loadTeamFile(out);
      expect(back.bots.find((bot) => bot.name === "Room Lead")).not.toHaveProperty("starters");
      expect(back.warnings).toEqual(['bot "Room Lead": a card has a secret taken out («redacted …»), so its cards are left as they are']);
      writes.length = 0;
      expect(await reconcile(client, back, options())).toMatchObject({ created: 0, changed: 0, deleted: 0, writes: 0 });
      expect(lead.starters).toEqual(cards);

      lead.starters = [cards[0]];
      const clean = join(dir, "clean.yaml");
      await teamExportVerb(exportContext(client, clean));
      const round = loadTeamFile(clean);
      expect(round.bots.find((bot) => bot.name === "Room Lead")!.starters).toEqual([cards[0]]);
      expect(round.warnings).toEqual([]);
      lead.starters = undefined;
      writes.length = 0;
      expect(await reconcile(client, round, options())).toMatchObject({ changed: 1, writes: 1 });
      expect(writes).toEqual([`PATCH /api/bots/${lead.id}`]);
      expect(lead.starters).toEqual([cards[0]]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it.each(["yaml", "json"])("round-trips cron routines in %s export, redacts routine prompt secrets, and skips unsupported routine types", async (extension) => {
    const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const { client, writes, state } = workspace();
    await reconcile(client, file(), options());
    state.routines.push(
      { id: "r1", target: "bot", botId: "bot-1", name: "Weekly triage", prompt: "Run inbox triage.", enabled: true, overlap: "queue", sameConversation: true, runOn: "maus", timeoutMinutes: 15,
        schedule: { type: "cron", expression: "45 8 * * 3", timeZone: "Europe/Madrid" } },
      { id: "r2", target: "bot", botId: "bot-1", name: "Secret check", prompt: `Ping with ${KEY}`, enabled: false, runOn: "maus",
        schedule: { type: "cron", expression: "0 9 * * 1", timeZone: "UTC" } },
      { id: "r3", target: "bot", botId: "bot-1", name: "Interval poll", prompt: "Poll", enabled: true, runOn: "maus",
        schedule: { type: "interval", everyMinutes: 30 } },
      { id: "r4", target: "bot", botId: "bot-1", name: "Confined check", prompt: "Draft", enabled: true, runOn: "maus", access: "read-and-draft",
        schedule: { type: "cron", expression: "0 10 * * *", timeZone: "UTC" } },
      { id: "r5", target: "bot", botId: "bot-1", name: "weekly triage", prompt: "Duplicate case", enabled: false, runOn: "maus",
        schedule: { type: "cron", expression: "0 11 * * *", timeZone: "UTC" } },
      { id: "r6", target: "bot", botId: "bot-1", name: "Daily\nreport", prompt: "Multiline name", enabled: false, runOn: "maus",
        schedule: { type: "cron", expression: "0 12 * * *", timeZone: "UTC" } },
    );
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-routines-"));
    try {
      const out = join(dir, `team.${extension}`);
      const ctx = { verb: "team export", flags: { out }, positionals: [], env: {}, io: { out: () => undefined, err: () => undefined, readStdin: async () => "" },
        output: new Output({ out: () => undefined, err: () => undefined, readStdin: async () => "" }, {}), client: async () => client,
        signal: new AbortController().signal, defaultWaitMs: 1_000, botShell: false, saved: null, interactive: false, confirm: async () => false, openBrowser: async () => false } as VerbContext;
      const exported = await teamExportVerb(ctx);
      expect(exported.result).toMatchObject({ routines: 2 });
      expect((exported.result as Rec).redacted).toContain('routine "Secret check" for "Room Lead" prompt');
      expect((exported.result as Rec).skipped).toEqual(expect.arrayContaining([
        'routine "Interval poll" for "Room Lead": interval schedule is not exported in a team file',
        'routine "Confined check" for "Room Lead": uses fields not yet exported in a team file',
        'routine "weekly triage" for "Room Lead": duplicate case-insensitive routine name for "Room Lead" is not exported in a team file',
        'routine "Daily report" for "Room Lead": name is not valid in a team file (must be one line, 1-80 chars)',
      ]));
      expect(readFileSync(out, "utf8")).not.toContain(KEY);

      const back = loadTeamFile(out);
      expect(back.routines).toHaveLength(2);
      expect(back.routines?.find((r) => r.name === "Secret check")).not.toHaveProperty("prompt");

      writes.length = 0;
      const reapplied = await reconcile(client, back, options());
      expect(reapplied).toMatchObject({ created: 0, changed: 0, deleted: 0, writes: 0 });
      expect(state.routines.find((r) => r.id === "r2")!.prompt).toContain(KEY);
    } finally {
      await removeTempDir(dir);
    }
  });

  it.each(["yaml", "json"])("writes the rest of the %s export, names a listed skill whose details return 404, and says so in the file", async (extension) => {
    const { client, state } = workspace();
    await reconcile(client, file(), options());
    state.skills["bot-1"]!["missing-notes"] = { text: "---\nname: missing-notes\ndescription: Gone.\n---\nBody\n", enabled: true };
    state.skills["bot-1"]!["handbook"] = { text: "---\nname: handbook\ndescription: Kept.\n---\nHandbook body\n", enabled: true };
    const broken = failingSkillDetail(client, { "missing-notes": 404 });
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-missing-skill-"));
    try {
      const out = join(dir, `team.${extension}`);
      const exported = await teamExportVerb(exportContext(broken, out));
      const leadBack = loadTeamFile(out).bots.find((bot) => bot.name === "Room Lead")!;
      expect(leadBack.skills.map((skill) => skill.name)).toEqual(["launch-report", "handbook"]);
      expect(leadBack.skills[0]!.text).toContain("Body");
      expect(leadBack.skills[1]!.text).toContain("Handbook body");
      expect(existsSync(join(dir, "skills/room-lead/launch-report/SKILL.md"))).toBe(true);
      expect(existsSync(join(dir, "skills/room-lead/handbook/SKILL.md"))).toBe(true);
      expect(existsSync(join(dir, "skills/room-lead/missing-notes/SKILL.md"))).toBe(false);
      const skipped = [`skill "missing-notes" for "Room Lead": the server can't read its text (changed after review, or gone)`];
      expect(exported.result).toMatchObject({ skills: 2, skipped });
      expect(parseYaml(readFileSync(out, "utf8")).notExported).toEqual(skipped);
      expect(exported.human).toContain(`not exported: skill "missing-notes" for "Room Lead": the server can't read its text (changed after review, or gone)`);
      expect(exported.view!.of()).toMatchObject({ next: expect.arrayContaining([`Not exported: ${skipped[0]}`]) });
    } finally {
      await removeTempDir(dir);
    }
  });

  it("still writes the team file when every listed skill is missing, and names each one", async () => {
    const { client, state } = workspace();
    await reconcile(client, file(), options());
    const ghostText = "---\nname: ghost\ndescription: Gone.\n---\nBody\n";
    state.skills["bot-1"]!["ghost-a"] = { text: ghostText, enabled: true };
    state.skills["bot-1"]!["ghost-b"] = { text: ghostText, enabled: true };
    const broken = failingSkillDetail(client, { "launch-report": 404, "ghost-a": 404, "ghost-b": 404 });
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-all-missing-"));
    try {
      const out = join(dir, "team.yaml");
      const exported = await teamExportVerb(exportContext(broken, out));
      const skipped = [
        `skill "launch-report" for "Room Lead": the server can't read its text (changed after review, or gone)`,
        `skill "ghost-a" for "Room Lead": the server can't read its text (changed after review, or gone)`,
        `skill "ghost-b" for "Room Lead": the server can't read its text (changed after review, or gone)`,
      ];
      expect(exported.result).toMatchObject({ skills: 0, skipped });
      expect(parseYaml(readFileSync(out, "utf8")).notExported).toEqual(skipped);
      const back = loadTeamFile(out);
      const leadBack = back.bots.find((bot) => bot.name === "Room Lead")!;
      expect(leadBack.skills).toEqual([]);
      expect(leadBack.title).toBe("Launch rehearsal lead");
      expect(back.bots.some((bot) => bot.name === "Priya")).toBe(true);
      expect(existsSync(join(dir, "skills", "room-lead"))).toBe(false);
    } finally {
      await removeTempDir(dir);
    }
  });

  it.each(["yaml", "json"])("lists nothing as left out of a complete %s export", async (extension) => {
    const { client } = workspace();
    await reconcile(client, file(), options());
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-complete-"));
    try {
      const out = join(dir, `team.${extension}`);
      const exported = await teamExportVerb(exportContext(client, out));
      expect(exported.result).toMatchObject({ skipped: [] });
      expect(parseYaml(readFileSync(out, "utf8"))).not.toHaveProperty("notExported");
      expect(exported.human.some((line) => line.startsWith("not exported:"))).toBe(false);
      expect(loadTeamFile(out).bots.find((bot) => bot.name === "Room Lead")!.skills.map((skill) => skill.name)).toEqual(["launch-report"]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("fails the export on a non-404 skill read instead of writing a partial team file", async () => {
    const { client } = workspace();
    await reconcile(client, file(), options());
    const broken = failingSkillDetail(client, { "launch-report": 500 });
    const dir = mkdtempSync(join(tmpdir(), "omb-team-export-server-error-"));
    try {
      const out = join(dir, "team.yaml");
      await expect(teamExportVerb(exportContext(broken, out))).rejects.toThrow(/500/);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(join(dir, "skills", "room-lead"))).toBe(false);
    } finally {
      await removeTempDir(dir);
    }
  });
});
