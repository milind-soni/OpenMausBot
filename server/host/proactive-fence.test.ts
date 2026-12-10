import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import type { Routine } from "../routines.ts";
import { Store } from "../store.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { createProactive } from "./proactive.ts";
import type { RoutineChecksDeps } from "./routine-checks.ts";

const seen = vi.hoisted(() => ({ deps: null as null | { fenced(routine: Routine): boolean } }));
vi.mock("./routine-checks.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./routine-checks.ts")>();
  return { ...actual, createRoutineChecks: (deps: RoutineChecksDeps) => { seen.deps = deps; return actual.createRoutineChecks(deps); } };
});

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const DRIVERS: Record<string, string> = { claude: "claudeAgent", codex: "codex" };
const CLAUDE: ModelSelection = { instanceId: "claude", model: "claude-haiku-5-5" };
const CODEX: ModelSelection = { instanceId: "codex", model: "gpt-6" };

function fencedFor(botModel: ModelSelection, routineModel?: (routine: Routine) => ModelSelection | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "omb-proactive-fence-"));
  dirs.push(dir);
  const store = new Store(() => botModel);
  const chief = store.createBot({ name: "Chief" });
  createProactive({
    store, cfg: {} as AppConfig, dataDir: dir, team: false, routines: () => null,
    composio: { configured: () => true, connectedServices: async () => ({}), relayMcp: async () => ({ status: 200, bytes: new Uint8Array() }) },
    registry: { get: (instanceId) => ({ driverKind: DRIVERS[instanceId] ?? "", adapter: {} as never }) },
    mainThread: (botId) => store.bot(botId)?.threadId, threadBusy: () => false, notify: () => {}, engineName: () => "Claude", needsYou: () => [],
    hostTimeZone: () => "UTC", decide: () => {}, stale: () => false, release: () => {}, owned: () => {},
    ...(routineModel ? { routineModel } : {}),
  });
  return (modelSelection?: ModelSelection) => seen.deps!.fenced({ botId: chief.id, ...(modelSelection ? { modelSelection } : {}) } as Routine);
}

describe("a read-and-draft routine's fence", () => {
  it("follows the model the routine's run opens on, not only the bot's", () => {
    const own = (routine: Routine) => routine.modelSelection;
    expect(fencedFor(CODEX, own)(CLAUDE)).toBe(true);
    expect(fencedFor(CLAUDE, own)(CODEX)).toBe(false);
  });

  it("follows the bot's model when the routine has none, or its own is not the one its run opens on", () => {
    expect(fencedFor(CLAUDE, (routine) => routine.modelSelection)()).toBe(true);
    expect(fencedFor(CODEX, (routine) => routine.modelSelection)()).toBe(false);
    expect(fencedFor(CODEX, () => undefined)(CLAUDE)).toBe(false);
  });
});
