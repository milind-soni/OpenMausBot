import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { itemKey } from "../electron/cloud-send-parts.mjs";
import { createAppWatch } from "./app-watch/engine.ts";
import { world } from "./app-watch/testing/world.ts";
import { CalendarCallManager } from "./calendar-calls.ts";
import { automatedBot, automationSwitches, importedSkillHash, kindRecord, moveItems, moveKindsRoute, type MoveKindsDeps } from "./cloud-send-kinds.ts";
import { IMPORTED_SKILLS_DIR, readImportedSkills } from "./imported-skills.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { installLibrarySkill, readSkillLibraryIndex } from "./skill-library.ts";
import { WebhookManager } from "./webhooks.ts";

const HERE = "/Users/amit/.openmausbot";
const OWNER = { person: "p_owner0000000000000000", name: "Amit" };

/** Routines held in memory as the routine manager holds them, adopting the way it does. */
function routinesHeld(routines: Routine[] = [], runs: RoutineRun[] = []) {
  return {
    routines, runs,
    listRoutines: () => routines.map((routine) => structuredClone(routine)),
    listRuns: () => runs.map((run) => structuredClone(run)),
    adopt(apply: (held: { routines: Routine[]; runs: RoutineRun[] }) => Routine[]) { apply({ routines, runs }); },
  };
}
const routine = (fields: Partial<Routine> = {}): Routine => ({ id: "r1", name: "Morning", prompt: `Read ${HERE}/workspaces/b1/notes.md`, target: "bot", botId: "b1", runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1] } as never, durationMinutes: 15, attachments: [{ id: "a1", kind: "file", name: "plan.md", path: `${HERE}/attachments/plan.md`, size: 4 }] as never,
  nextRunAt: 123, createdAt: 1, updatedAt: 2, ...fields });
const run = (id: string, status: string, fields: Partial<RoutineRun> = {}): RoutineRun => ({ id, routineId: "r1", routineName: "Morning", target: "bot", botId: "b1", runOn: "maus",
  scheduledFor: 10, status: status as never, manual: false, createdAt: 10, output: `Wrote ${HERE}/workspaces/b1/out.md`, ...fields });

function deps(dataDir: string, over: Partial<MoveKindsDeps> = {}): MoveKindsDeps & { owned: Array<[string, string]>; patched: Array<[string, unknown]>; chief: string[] } {
  const bots = new Map<string, Record<string, unknown>>([["b1", { id: "b1", name: "Scout", projects: [{ id: "p-cloud", name: "Mine" }] }]]);
  const owned: Array<[string, string]> = [], patched: Array<[string, unknown]> = [], chief: string[] = [];
  return {
    dataDir, owned, patched, chief,
    store: { bots: [...bots.values()] as never, bot: (id: string) => bots.get(id) as never, group: () => undefined,
      patchBot: (id: string, patch: object) => { patched.push([id, patch]); Object.assign(bots.get(id)!, patch); return bots.get(id) as never; },
      setChiefOfStaff: (id: string | null) => { chief.push(String(id)); return []; } } as never,
    routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null, claudeCodeSkills: () => [],
    instanceExists: (id) => id === "claude", owner: () => OWNER, ownRoutine: (r, person) => owned.push([r.id, person]),
    ...over,
  };
}

async function ask(d: MoveKindsDeps, method: string, query: string, body?: unknown) {
  let answered: { status: number; body: any } | undefined;
  await moveKindsRoute(d, { path: "/api/cloud-send/kind", method, url: new URL(`http://127.0.0.1/api/cloud-send/kind${query}`), auth: {} as never, req: {} as never,
    res: { setHeader() {} } as never, json: ((_res: unknown, status: number, value: unknown) => { answered = { status, body: value }; }) as never, readBody: (async () => body) as never });
  return answered!;
}
const take = (d: MoveKindsDeps, key: string, record: unknown, runs?: unknown[]) => ask(d, "PUT", "", { v: 1, key, dataDir: HERE, record, ...(runs ? { runs } : {}) });

describe("what a move compares", () => {
  it("hashes a definition the same on both servers once each names its own data folder, apart from its switch and next time", () => {
    const here = routinesHeld([routine()], [run("run-1", "completed")]);
    const [mine] = moveItems(deps(HERE, { routines: () => here }), new Set(["b1"])).filter((item) => item.kind === "routine");
    const cloud = "/data/.openmausbot";
    const moved = routine({ prompt: `Read ${cloud}/workspaces/b1/notes.md`, attachments: [{ id: "a1", kind: "file", name: "plan.md", path: `${cloud}/attachments/plan.md`, size: 4 }] as never,
      enabled: false, nextRunAt: null, updatedAt: 99 });
    const [theirs] = moveItems(deps(cloud, { routines: () => routinesHeld([moved], [run("run-1", "completed", { output: `Wrote ${cloud}/workspaces/b1/out.md` })]) }), new Set(["b1"]));
    expect(theirs).toEqual(mine);
    expect(mine).toMatchObject({ key: itemKey.moved("routine", "r1"), kind: "routine", bot: "b1" });
    const edited = moveItems(deps(HERE, { routines: () => routinesHeld([routine({ prompt: "Something else" })], [run("run-1", "completed")]) }), new Set(["b1"]))[0]!;
    expect(edited.parts.def).not.toBe(mine!.parts.def);
    const ranAgain = moveItems(deps(HERE, { routines: () => routinesHeld([routine()], [run("run-1", "completed"), run("run-2", "failed")]) }), new Set(["b1"]))[0]!;
    expect([ranAgain.parts.def, ranAgain.parts.runs === mine!.parts.runs]).toEqual([mine!.parts.def, false]);
  });

  it("moves Pause after firing once with the routine, and counts a change to it", async () => {
    const sent = kindRecord(deps(HERE, { routines: () => routinesHeld([routine({ pauseAfterFiring: true })]) }), "routine", "r1")!.record;
    expect(sent).toMatchObject({ pauseAfterFiring: true });
    const held = routinesHeld();
    expect((await take(deps(mkdtempSync(join(tmpdir(), "omb-kinds-")), { routines: () => held }), itemKey.moved("routine", "r1"), sent)).status).toBe(200);
    expect(held.routines[0]!.pauseAfterFiring).toBe(true);
    const hash = (fields: Partial<Routine>) => moveItems(deps(HERE, { routines: () => routinesHeld([routine(fields)]) }), new Set(["b1"]))[0]!.parts.def;
    expect(hash({ pauseAfterFiring: true })).not.toBe(hash({}));
  });

  it("tells the move whether a routine is on here, for the switch that turns it on there", () => {
    const record = (enabled: boolean) => kindRecord(deps(HERE, { routines: () => routinesHeld([routine({ enabled })]) }), "routine", "r1")!.record as { enabled?: boolean };
    expect([record(true).enabled, record(false).enabled]).toEqual([true, false]);
  });

  it("carries automations only of the bots a move carries", () => {
    const items = moveItems(deps(HERE, { routines: () => routinesHeld([routine(), routine({ id: "r2", botId: "starter" })]) }), new Set(["b1"]));
    expect(items.map((item) => item.key)).toEqual([itemKey.moved("routine", "r1")]);
  });
});

describe("My Cloud takes a routine", () => {
  it("under its own id, switched off, with its finished runs, this computer's folder named as its own, and as its owner's", async () => {
    const cloud = mkdtempSync(join(tmpdir(), "omb-kinds-"));
    const held = routinesHeld();
    const d = deps(cloud, { routines: () => held });
    const runs = [run("run-1", "completed"), run("run-2", "running"), run("run-3", "failed", { routineId: "r9" })];
    expect((await take(d, itemKey.moved("routine", "r1"), { ...routine() }, runs)).status).toBe(200);
    expect(held.routines).toEqual([expect.objectContaining({ id: "r1", enabled: false, nextRunAt: null, prompt: `Read ${join(cloud, "workspaces", "b1", "notes.md")}` })]);
    expect((held.routines[0]!.attachments as Array<{ path: string }>)[0]!.path).toBe(join(cloud, "attachments", "plan.md"));
    expect(held.runs.map((entry) => [entry.id, entry.output])).toEqual([["run-1", `Wrote ${join(cloud, "workspaces", "b1", "out.md")}`]]);
    expect(d.owned).toEqual([["r1", OWNER.person]]);

    held.routines[0]!.enabled = true;
    held.routines[0]!.nextRunAt = 555;
    expect((await take(d, itemKey.moved("routine", "r1"), { ...routine({ name: "Morning, earlier" }) }, runs)).status).toBe(200);
    expect(held.routines).toEqual([expect.objectContaining({ id: "r1", name: "Morning, earlier", enabled: true, nextRunAt: 555 })]);
    expect(held.runs, "a run it has is never added twice").toHaveLength(1);
  });

  it("with every bot it runs for, and only once they are all there", async () => {
    const held = routinesHeld();
    expect(moveItems(deps(HERE, { routines: () => routinesHeld([routine({ botIds: ["b1", "b2"] })]) }), new Set(["b1"])), "it waits for all its bots").toEqual([]);
    const both = moveItems(deps(HERE, { routines: () => routinesHeld([routine({ botIds: ["b1", "b2"] })]) }), new Set(["b1", "b2"]))[0]!;
    const one = moveItems(deps(HERE, { routines: () => routinesHeld([routine()]) }), new Set(["b1", "b2"]))[0]!;
    expect(both.parts.def, "the bots are part of its definition").not.toBe(one.parts.def);
    expect((await take(deps("/data", { routines: () => held }), itemKey.moved("routine", "r1"), routine({ botIds: ["b1", "gone"] }))).status).toBe(409);
    const d = deps(mkdtempSync(join(tmpdir(), "omb-kinds-")), { routines: () => held });
    (d.store as unknown as { bot: (id: string) => unknown }).bot = (id: string) => (["b1", "b2"].includes(id) ? { id } : undefined);
    expect((await take(d, itemKey.moved("routine", "r1"), routine({ botIds: ["b1", "b2"] }))).status).toBe(200);
    expect(held.routines[0]!.botIds).toEqual(["b1", "b2"]);
  });

  it("only from its owner, only once its bot is there", async () => {
    const held = routinesHeld();
    expect((await take(deps("/data", { routines: () => held, owner: () => null }), itemKey.moved("routine", "r1"), routine())).status).toBe(403);
    expect((await take(deps("/data", { routines: () => held }), itemKey.moved("routine", "r1"), routine({ botId: "gone" }))).status).toBe(409);
    expect(held.routines).toEqual([]);
  });
});

describe("My Cloud takes an app event", () => {
  const appEvents = (service: { available: true } | { available: false; reason: "self-hosted" | "unavailable" }) => {
    const adopted: string[] = [];
    return { adopted, list: () => [], remove: async () => false, service: () => service,
      adopt: async (record: { id: string }) => { adopted.push(record.id); return record as never; } };
  };
  const event = { id: "t1", botId: "b1", name: "Reply to email", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", config: {}, enabled: true };

  it("refuses it for good while connected apps are not set up there, so the move goes on without it", async () => {
    for (const reason of ["unavailable", "self-hosted"] as const) {
      const there = appEvents({ available: false, reason });
      const answer = await take(deps(HERE, { appEvents: () => there as never }), itemKey.moved("app-event", "t1"), event);
      expect(answer).toMatchObject({ status: 409, body: { final: true } });
      expect(answer.body.error).toMatch(/stays on the computer it came from/u);
      expect(there.adopted).toEqual([]);
    }
  });

  it("takes it where connected apps are set up, and a refusal that may pass is not final", async () => {
    const there = appEvents({ available: true });
    expect((await take(deps(HERE, { appEvents: () => there as never }), itemKey.moved("app-event", "t1"), event)).status).toBe(200);
    expect(there.adopted).toEqual(["t1"]);
    const notYet = await take(deps(HERE), itemKey.moved("app-event", "t1"), event);
    expect(notYet.status).toBe(503);
    expect(notYet.body.final).toBeUndefined();
  });
});

describe("My Cloud takes what a bot watches and follows", () => {
  type Engine = ReturnType<typeof createAppWatch>;
  const place = (engine: Engine) => deps(HERE, { appWatch: () => ({ ...engine, moves: (botId: string) => engine.moves(botId, false) }) });
  const key = itemKey.moved("app-watch", "b1");
  const two = () => { const here = world(), there = world(); for (const w of [here, there]) w.bot("b1"); return { here, there, end() { there.end(); here.end(); } }; };

  it("as one item of its bot, which arrives doing nothing until it is switched on there, and reads the same on both sides", async () => {
    const { here, there, end } = two();
    try {
      here.watcher("b1", "ca_1", "gmail", { rules: ["Never parking."] });
      await here.send("b1", "b1-main", "t1");
      const [mine] = moveItems(place(here.engine), new Set(["b1"]));
      expect(mine).toMatchObject({ key, kind: "app-watch", bot: "b1", parts: { def: expect.any(String) } });
      expect(automationSwitches(place(here.engine))).toEqual([{ key, on: true }]);
      const got = await ask(place(here.engine), "GET", `?key=${key}`);
      expect(got.body.record).toMatchObject({ enabled: true, watches: [{ rules: ["Never parking."] }], followed: [{ subjectId: "t1" }] });
      expect((await take(place(there.engine), key, JSON.parse(JSON.stringify(got.body.record)))).status).toBe(200);
      expect(moveItems(place(there.engine), new Set(["b1"])).map(({ parts }) => parts)).toEqual([mine!.parts]);
      expect([automationSwitches(place(there.engine)), there.engine.wanted()]).toEqual([[], []]);
      const later = { ...here.engine.moves("b1", true)!, seen: ["of another bot"], checks: [], botSent: [{ key: "too", at: 1 }] };
      expect(moveItems(deps(HERE, { appWatch: () => ({ ...here.engine, moves: () => later }) }), new Set(["b1"]))[0]!.parts, "another bot goes on with the account").toEqual(mine!.parts);
    } finally { end(); }
  });

  it("only of the bots a move carries, never for a team, and not at all where a bot has nothing", () => {
    const { here, end } = two();
    try {
      here.watcher("b1");
      expect(moveItems(place(here.engine), new Set(["b2"]))).toEqual([]);
      expect(moveItems(place(here.engine), new Set(["b1"]), { id: "b1" }), "another person's place").toEqual([]);
      expect(automationSwitches(place(here.engine), "b1")).toEqual([]);
      const empty = place(world().engine);
      expect([moveItems(empty, new Set(["b1"])), automationSwitches(empty)]).toEqual([[], []]);
    } finally { end(); }
  });

  it("counts a bot that watches as in use", () => {
    const { here, there, end } = two();
    try {
      here.watcher("b1");
      expect([automatedBot(place(here.engine), "b1"), automatedBot(place(there.engine), "b1")]).toEqual([true, false]);
    } finally { end(); }
  });

  it("only once its bot is there; a record this version cannot read, or a place where no bot watches, lets the move go on without it", async () => {
    const { there, end } = two();
    try {
      expect(await take(place(there.engine), itemKey.moved("app-watch", "gone"), { enabled: true })).toMatchObject({ status: 409, body: { error: "This bot is not on My Cloud yet." } });
      expect(await take(place(there.engine), key, { enabled: true })).toMatchObject({ status: 400, body: { final: true } });
      expect(await take(deps(HERE), key, { enabled: true })).toMatchObject({ status: 409, body: { final: true } });
    } finally { end(); }
  });
});

describe("My Cloud takes a webhook and a call", () => {
  it("a webhook gets an address and a secret of its own there and starts off; taken again, it keeps them and its switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-kinds-"));
    const here = new WebhookManager({ file: join(dir, "here.json"), botState: () => "ready", enqueue: () => ({ runId: "x" }) } as never);
    const there = new WebhookManager({ file: join(dir, "there.json"), botState: () => "ready", enqueue: () => ({ runId: "x" }) } as never);
    const made = here.create({ name: "Orders", prompt: "File it.", botId: "b1" });
    const d = deps(dir, { webhooks: () => there });
    expect((await take(d, itemKey.moved("webhook", made.webhook.id), made.webhook)).status).toBe(200);
    const arrived = there.list()[0]!;
    expect(arrived).toMatchObject({ id: made.webhook.id, name: "Orders", enabled: false });
    expect(arrived.endpointId).not.toBe(made.webhook.endpointId);
    const secret = there.currentSecret(arrived.id, false)!.secret!;
    expect(secret).toMatch(/^whsec_/u);
    expect(secret).not.toBe(made.secret);
    there.update(arrived.id, { enabled: true });
    expect((await take(d, itemKey.moved("webhook", made.webhook.id), { ...made.webhook, prompt: "File it twice." })).status).toBe(200);
    expect(there.list()[0]).toMatchObject({ endpointId: arrived.endpointId, enabled: true, prompt: "File it twice." });
    expect(there.currentSecret(arrived.id, false)!.secret).toBe(secret);
  });

  it("a scheduled call starts unscheduled until it is switched on there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-kinds-"));
    const calls = new CalendarCallManager({ file: join(dir, "calls.json"), botExists: (id) => id === "b1" });
    const call = { id: "c1", name: "Sync", description: "", botIds: ["b1"], schedule: { type: "daily" as const, time: "10:00", weekdays: [1] }, durationMinutes: 30,
      attachments: [], nextRunAt: 999, createdAt: 1, updatedAt: 2 };
    expect((await take(deps(dir, { calls: () => calls }), itemKey.moved("call", "c1"), call)).status).toBe(200);
    expect(calls.get("c1")).toMatchObject({ id: "c1", nextRunAt: null, createdAt: 1 });
    expect((await take(deps(dir, { calls: () => calls }), itemKey.moved("call", "c1"), { ...call, botIds: ["gone"] })).status).toBe(409);
  });
});

describe("My Cloud sets a bot's move-only fields", () => {
  it("as this computer has them: its own projects kept beside, an engine or library skill it lacks left out, and absent ones cleared", async () => {
    installLibrarySkill({ name: "digest", instructions: "---\nname: digest\ndescription: Digest.\n---\n\nDigest.\n", source: "test" });
    const d = deps("/data");
    const fields = { hidden: null, pinned: true, chiefOfStaff: true, managedSections: ["Ops", "Ops"], fallback: [{ instanceId: "claude", model: "h" }, { instanceId: "gone", model: "x" }],
      projects: [{ id: "p1", name: "Launch", emoji: "🚀" }], playbooks: [{ key: "k", name: "Close", summary: "s", triggers: ["t"], instructions: "i" }], installedPackage: null,
      assignedSkills: ["digest", "missing"] };
    expect((await take(d, "bot:b1", fields)).status).toBe(200);
    expect(d.patched[0]![1]).toEqual({ pinned: true, managedSections: ["Ops"], fallback: [{ instanceId: "claude", model: "h" }],
      projects: [{ id: "p1", name: "Launch", emoji: "🚀" }, { id: "p-cloud", name: "Mine" }], playbooks: fields.playbooks, installedPackage: undefined, assignedSkills: ["digest"] });
    expect(d.chief).toEqual(["b1"]);
    expect((await take(d, "bot:b1", { hidden: true, chiefOfStaff: false })).status).toBe(200);
    expect(d.patched.at(-1)![1]).toEqual({ hidden: true, chiefOfStaff: false });
    expect((await take(d, "bot:b1", { soul: "not a move field" })).status).toBe(400);
    expect((await take(d, "bot:nobody", { pinned: true })).status).toBe(409);
  });

  it("this computer answers a bot's record with its own name, which a MausBot that moves is named for when the place it goes keeps its own (email 1a1c22b6)", async () => {
    const before = process.env.OMB_ENVIRONMENT_LABEL;
    process.env.OMB_ENVIRONMENT_LABEL = "Amits-MacBook-Pro.local";
    try {
      const answer = await ask(deps("/data"), "GET", `?key=${encodeURIComponent("bot:b1")}`);
      expect(answer).toMatchObject({ status: 200, body: { computer: "Amits-MacBook-Pro" } });
      expect((await ask(deps("/data"), "PUT", "", { v: 1, key: "bot:b1", dataDir: HERE, record: { pinned: true }, computer: "x".repeat(121) })).status).toBe(400);
    } finally {
      if (before === undefined) delete process.env.OMB_ENVIRONMENT_LABEL; else process.env.OMB_ENVIRONMENT_LABEL = before;
    }
  });
});

describe("skill extras", () => {
  it("an imported skill arrives with every file and hashes the same as the copy this computer keeps", async () => {
    const input = { name: "invoice-check", skillMd: "---\nname: invoice-check\ndescription: Check.\n---\n\nCheck.\n", files: [{ path: "references/rules.md", content: "Add up.\n", executable: false }],
      entry: { description: "Check.", source: "claudeCode" as const, root: "~/.claude/skills", origin: "~/.claude/skills/invoice-check", label: "Claude Code/invoice-check", sha256: "a".repeat(64), warnings: [] } };
    const d = deps("/data", { claudeCodeSkills: () => [input] });
    const [listed] = moveItems(d, new Set()).filter((item) => item.kind === "imported-skill");
    expect(listed).toEqual({ key: itemKey.moved("imported-skill", "invoice-check"), kind: "imported-skill", label: "invoice-check", id: "invoice-check", parts: { files: importedSkillHash(input) } });
    expect((await take(deps("/data"), listed!.key, kindRecord(d, "imported-skill", "invoice-check")!.record)).status).toBe(200);
    expect(readImportedSkills()["invoice-check"]).toMatchObject({ source: "claudeCode", label: "Claude Code/invoice-check" });
    const kept = moveItems(deps("/data"), new Set()).find((item) => item.key === listed!.key);
    expect(kept, "the copy kept here now hashes as the person's own folder did").toEqual(listed);
    expect((await take(deps("/data"), listed!.key, { ...input, files: [{ path: "../escape.md", content: "x", executable: false }] })).status).toBe(400);
  });

  it("a library skill arrives with its review state, and a changed one replaces My Cloud's copy", async () => {
    const text = (body: string) => `---\nname: weekly\ndescription: ${body}\n---\n\n${body}\n`;
    const record = (body: string, reviewState: "approved" | "disabled") => ({ entry: { name: "weekly", description: body, source: "here", reviewState, warnings: [] }, text: text(body) });
    expect((await take(deps("/data"), itemKey.moved("library-skill", "weekly"), record("Weekly.", "approved"))).status).toBe(200);
    expect(readSkillLibraryIndex().weekly).toMatchObject({ reviewState: "approved" });
    expect((await take(deps("/data"), itemKey.moved("library-skill", "weekly"), record("Weekly, shorter.", "approved"))).status).toBe(200);
    expect(readSkillLibraryIndex().weekly).toMatchObject({ description: "Weekly, shorter.", reviewState: "approved" });
  });
});

describe("daily AI usage during a move", () => {
  it("carries grants without run history, retaining destination grants across retries", async () => {
    const now = Date.now();
    const here = routinesHeld([routine({ maxAiRunsPerDay: 5, checkRunTimes: [now - 20, now - 20] })]);
    const sent = kindRecord(deps(HERE, { routines: () => here }), "routine", "r1")!;
    expect(sent.record).toMatchObject({ maxAiRunsPerDay: 5, checkRunTimes: [now - 20, now - 20] });
    const held = routinesHeld([routine({ checkRunTimes: [now - 10] })]);
    const cloud = deps("/data", { routines: () => held });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await ask(cloud, "PUT", "", { v: 2, key: "routine:r1", dataDir: HERE, ...sent })).toMatchObject({ status: 200, body: { v: 2, ok: true } });
      expect(held.routines[0]).toMatchObject({ maxAiRunsPerDay: 5, checkRunTimes: [now - 20, now - 20, now - 10] });
    }
  });

  it("rejects an invalid cap before adoption", async () => {
    const held = routinesHeld();
    const cloud = deps("/data", { routines: () => held });
    for (const maxAiRunsPerDay of [0, 1.5, 1441]) {
      expect((await take(cloud, "routine:r1", routine({ maxAiRunsPerDay }))).status).toBe(400);
    }
    expect(held.routines).toHaveLength(0);
  });
});

describe("what a copy takes for new", () => {
  it("is refused over one My Cloud holds under its id or name, listed or not, and taken where it holds none", async () => {
    const held = routinesHeld([routine({ name: "My Cloud's own" })]);
    const d = deps("/data", { routines: () => held });
    // Its bot is one nobody used: My Cloud's summary leaves the routine out, and it still holds it.
    expect(moveItems(d, new Set()).filter((item) => item.kind === "routine")).toEqual([]);
    const sent = { ...kindRecord(deps(HERE, { routines: () => routinesHeld([routine()]) }), "routine", "r1")!.record as object, name: "This computer's" };
    expect(await ask(d, "PUT", "", { v: 1, key: "routine:r1", dataDir: HERE, record: sent, absent: true })).toMatchObject({ status: 409, body: { held: true } });
    expect(held.routines[0]).toMatchObject({ name: "My Cloud's own" });
    const empty = routinesHeld();
    expect((await ask(deps("/data", { routines: () => empty }), "PUT", "", { v: 1, key: "routine:r1", dataDir: HERE, record: sent, absent: true })).status).toBe(200);
    expect(empty.routines.map((entry) => entry.name)).toEqual(["This computer's"]);
    // A library skill My Cloud holds is its own too, whatever it can read of it.
    const library = { entry: { name: "notes-held", description: "Here.", source: "here", reviewState: "approved", warnings: [] }, text: "---\nname: notes-held\ndescription: Here.\n---\n\nHere.\n" };
    expect("error" in installLibrarySkill({ name: "notes-held", description: "Mine.", instructions: "---\nname: notes-held\ndescription: Mine.\n---\n\nMine.\n", source: "cloud", reviewState: "disabled" })).toBe(false);
    expect(await ask(deps("/data"), "PUT", "", { v: 1, key: "library-skill:notes-held", dataDir: HERE, record: library, absent: true })).toMatchObject({ status: 409, body: { held: true } });
    expect(readSkillLibraryIndex()["notes-held"]).toMatchObject({ description: "Mine.", reviewState: "disabled" });
    // An imported skill's folder My Cloud holds and does not list (no entry, nothing it can read) is its own too.
    mkdirSync(join(IMPORTED_SKILLS_DIR, "loose-held"), { recursive: true });
    writeFileSync(join(IMPORTED_SKILLS_DIR, "loose-held", "notes.md"), "Mine.\n");
    expect(moveItems(deps("/data"), new Set()).map((item) => item.key)).not.toContain("imported-skill:loose-held");
    const skill = { name: "loose-held", skillMd: "---\nname: loose-held\ndescription: Here.\n---\n\nHere.\n", files: [],
      entry: { description: "Here.", source: "claudeCode", root: "~/.claude/skills", origin: "~/.claude/skills/loose-held", label: "Claude Code/loose-held", sha256: "b".repeat(64), warnings: [] } };
    expect(await ask(deps("/data"), "PUT", "", { v: 1, key: "imported-skill:loose-held", dataDir: HERE, record: skill, absent: true })).toMatchObject({ status: 409, body: { held: true } });
    expect(readImportedSkills()["loose-held"]).toBeUndefined();
  });

  it("a bot is in use once any automation names it: a routine among its bots, a call, a webhook, an app event; the watch as made is not use", () => {
    const pair = routinesHeld([routine({ botId: "b1", botIds: ["b1", "quiet"] })]);
    expect(automatedBot({ routines: () => pair }, "quiet")).toBe(true);
    expect(automatedBot({ routines: () => routinesHeld() }, "quiet")).toBe(false);
    expect(automatedBot({ routines: () => routinesHeld(), webhooks: () => ({ list: () => [{ botId: "quiet" }] }) as never }, "quiet")).toBe(true);
    expect(automatedBot({ routines: () => routinesHeld(), calls: () => ({ list: () => [{ botIds: ["b1", "quiet"] }] }) as never }, "quiet")).toBe(true);
    expect(automatedBot({ routines: () => routinesHeld(), appEvents: () => ({ list: () => [{ botId: "quiet" }] }) as never }, "quiet")).toBe(true);
  });
});
