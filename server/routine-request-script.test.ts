import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DirectApply } from "./direct-apply.ts";
import { RoutineRequestService, type RoutineRequestMessage, type RoutineRequestOptionCard, type RoutineRequestStore } from "./routine-requests.ts";
import { routineRequestCardDataSchema } from "./routine-request-schemas.ts";
import { RoutineManager } from "./routines.ts";
import "./server-line-packs.ts";

class MemoryStore implements RoutineRequestStore {
  readonly messages: RoutineRequestMessage[] = [];
  messagesFor(): RoutineRequestMessage[] { return this.messages; }
  appendMessage(_threadId: string, message: { card: RoutineRequestOptionCard }): RoutineRequestMessage {
    const stored = { id: `message-${this.messages.length + 1}`, card: message.card };
    this.messages.push(stored);
    return stored;
  }
  patchMessage(_threadId: string, messageId: string, patch: { card: RoutineRequestOptionCard }): RoutineRequestMessage | null {
    const message = this.messages.find((candidate) => candidate.id === messageId);
    if (message) message.card = patch.card;
    return message ?? null;
  }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(level: DirectApply | null = "self") {
  const dir = mkdtempSync(join(tmpdir(), "omb-au-req-"));
  dirs.push(dir);
  const now = Date.parse("2026-12-06T10:00:00Z");
  const routines = new RoutineManager({ file: join(dir, "routines.json"), now: () => now, botState: () => "ready", createTask: () => null, startTurn: async () => {} });
  const store = new MemoryStore();
  const service = new RoutineRequestService({ store, routines, now: () => now, timeZone: () => "UTC", autoApply: () => level });
  const submit = (proposal: unknown) => service.submit({ botId: "bot-a", threadId: "thread-a", proposal });
  const confirm = (requestId: string) => service.resolve({ botId: "bot-a", threadId: "thread-a", requestId, behavior: "allow" });
  return { routines, store, service, submit, confirm };
}

const CI = "const r = await tools.app('github', 'GITHUB_LIST_WORKFLOW_RUNS', { repo: 'web' }); if (r.workflow_runs?.[0]?.conclusion !== 'failure') return; return { send: { prompt: 'CI failed' } };";
const create = (script?: { code: string; args?: unknown }) => ({
  action: "create",
  routine: { name: "Watch CI", instructions: "Find out why the build failed.", schedule: { type: "interval", everyMinutes: 5 }, ...(script ? { script } : {}) },
});

describe("a script routine a bot asks for", () => {
  it("waits for the person on a card that shows its whole code and the tools it uses", async () => {
    const h = harness();
    const proposed = await h.submit(create({ code: CI, args: { repo: "web" } }));
    expect(proposed.state).toBe("pending");
    expect(h.routines.listRoutines()).toEqual([]);
    const card = h.store.messages[0]!.card!;
    expect(card.options).toEqual(["Confirm", "Cancel"]);
    expect(card.subtitle).toContain("Uses: connected app github");
    expect(card.subtitle).toContain(CI);
    expect(card.subtitle).toContain('Script args: {"repo":"web"}');
    expect(card.subtitle).toContain("The script runs about 288 times a day with no AI; the bot runs only when the script wakes it, at most 24 times a day.");
    expect(card.subtitle).not.toContain("Will run about 288 times a day");
    expect(routineRequestCardDataSchema.safeParse(card.routineRequest).success).toBe(true);

    expect(h.confirm(proposed.requestId)).toMatchObject({ state: "applied" });
    const [routine] = h.routines.listRoutines();
    expect(routine!.script).toMatchObject({ code: CI, args: { repo: "web" }, uses: ["app:github"] });
  });

  it("applies at once under Full access, as any routine change does", async () => {
    const h = harness("full-access");
    expect((await h.submit(create({ code: CI }))).state).toBe("applied");
    expect(h.routines.listRoutines()[0]!.script?.uses).toEqual(["app:github"]);
  });

  it("applies a routine without a script at once, as before", async () => {
    const h = harness();
    expect((await h.submit(create())).state).toBe("applied");
  });

  it("asks again for new code or new args, not for a rename, the same script or removing it", async () => {
    const h = harness();
    const first = await h.submit(create({ code: CI, args: { repo: "web" } }));
    h.confirm(first.requestId);
    const routine = h.routines.listRoutines()[0]!;
    const rename = await h.submit({ action: "update", routineId: routine.id, changes: { name: "Watch the web CI" } });
    expect(rename.state).toBe("applied");
    await expect(h.submit({ action: "update", routineId: routine.id, changes: { script: { code: CI, args: { repo: "web" } } } }), "the same code and args").rejects.toThrow(/Nothing changed/);
    const newArgs = await h.submit({ action: "update", routineId: routine.id, changes: { script: { args: { repo: "api" } } } });
    expect(newArgs.state, "args can name the command, address or tool a script runs").toBe("pending");
    expect(h.routines.routineById(routine.id)!.script!.args).toEqual({ repo: "web" });
    expect(h.confirm(newArgs.requestId)).toMatchObject({ state: "applied" });
    expect(h.routines.routineById(routine.id)!.script).toMatchObject({ code: CI, args: { repo: "api" } });
    const edited = await h.submit({ action: "update", routineId: routine.id, changes: { script: { code: `${CI}\n// and slack`, args: {} } } });
    expect(edited.state).toBe("pending");
    expect(h.routines.routineById(routine.id)!.script!.code).toBe(CI);
    expect(h.confirm(edited.requestId)).toMatchObject({ state: "applied" });
    expect(h.routines.routineById(routine.id)!.script!.code).toBe(`${CI}\n// and slack`);
    expect((await h.submit({ action: "update", routineId: routine.id, changes: { script: null } })).state).toBe("applied");
    expect(h.routines.routineById(routine.id)!.script).toBeUndefined();
  });

  it("refuses code sent back with the marks where trigger_info hid a secret, which would break the script", async () => {
    const h = harness("full-access");
    await h.submit(create({ code: "await fetch('https://api.example.com', { headers: { authorization: 'Bearer x' } }); return;" }));
    const routine = h.routines.listRoutines()[0]!;
    const hidden = "await fetch('https://api.example.com', { headers: { authorization: 'Bearer «redacted 40 chars»' } }); return;";
    await expect(h.submit({ action: "update", routineId: routine.id, changes: { script: { code: hidden, args: { repo: "api" } } } })).rejects.toThrow(/Send script_args alone/);
    expect(h.routines.routineById(routine.id)!.script!.code).toContain("Bearer x");
  });

  it("leaves a pending card as it is when the saved script is sent again, and changes only the rest of a change", async () => {
    const h = harness();
    h.confirm((await h.submit(create({ code: CI, args: { repo: "web" } }))).requestId);
    const routine = h.routines.listRoutines()[0]!;
    const pending = await h.submit({ action: "update", routineId: routine.id, changes: { script: { args: { repo: "api" } } } });
    const before = h.routines.routineById(routine.id)!.updatedAt;
    await expect(h.submit({ action: "update", routineId: routine.id, changes: { script: { args: { repo: "web" } } } })).rejects.toThrow("Nothing changed: this routine's script already has this code and these args.");
    expect(h.routines.routineById(routine.id)!.updatedAt).toBe(before);
    expect(h.confirm(pending.requestId), "the card was not made stale").toMatchObject({ state: "applied" });
    const renamed = await h.submit({ action: "update", routineId: routine.id, changes: { name: "Watch the API CI", script: { code: CI, args: { repo: "api" } } } });
    expect(renamed.state, "the unchanged script needs no card").toBe("applied");
    expect(h.routines.routineById(routine.id)).toMatchObject({ name: "Watch the API CI", script: { args: { repo: "api" } } });
  });

  it("takes args that happen to hold the characters trigger_info hides secrets with; only code is checked", async () => {
    const h = harness("full-access");
    await h.submit(create({ code: CI, args: { repo: "web" } }));
    const routine = h.routines.listRoutines()[0]!;
    expect((await h.submit({ action: "update", routineId: routine.id, changes: { script: { args: { mask: "••••••" } } } })).state).toBe("applied");
    expect(h.routines.routineById(routine.id)!.script).toMatchObject({ code: CI, args: { mask: "••••••" } });
  });

  it("refuses a program that changes routines or asks the AI before any card", async () => {
    const h = harness();
    await expect(h.submit(create({ code: "await tools.app('agents', 'delete_trigger', { trigger_id: 'x' });" }))).rejects.toThrow(/cannot create, change, pause or delete routines/);
    await expect(h.submit(create({ code: "return { send: { prompt: await ask.ai('?') } };" }))).rejects.toThrow(/never asks the AI/);
    expect(h.store.messages).toEqual([]);
  });

  it("takes a script added at Full access away again with Undo", async () => {
    const h = harness("full-access");
    await h.submit(create());
    const routine = h.routines.listRoutines()[0]!;
    const added = await h.submit({ action: "update", routineId: routine.id, changes: { script: { code: CI } } });
    expect(added.state).toBe("applied");
    expect(h.routines.routineById(routine.id)!.script?.uses).toEqual(["app:github"]);
    expect(h.service.undo({ botId: "bot-a", threadId: "thread-a", requestId: added.requestId })).toMatchObject({ claimed: true, state: "undone" });
    expect(h.routines.routineById(routine.id)!.script).toBeUndefined();
  });

  it("offers no Undo snapshot that would bring a script routine back without its script", async () => {
    const h = harness("full-access");
    await h.submit(create({ code: CI }));
    const routine = h.routines.listRoutines()[0]!;
    await h.submit({ action: "delete", routineId: routine.id });
    expect(h.store.messages.at(-1)!.card!.routineRequest!.undo?.before).toBeUndefined();
  });
});
