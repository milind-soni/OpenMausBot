import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import {
  applyMcpBotPatches, effectiveMcpNames, mcpPlanRefusal, invertMcpAccessPlan, isEmptyMcpAccessPlan, mcpAccessSnapshot, mcpAccessState, mcpFirstListIsStale, mcpPickerToggle, mcpPickerUseAll,
  mcpSelectionAllows, mcpSelectionWidens, mcpServerOnForBot, newBotsGetMcpServer, parseMcpAccessRequest, planMcpBotAccess, usesFixedMcpList,
  type McpAccessBot, type McpAccessPlan, type McpAccessRequest, type McpAccessServer, type McpBotSelection,
} from "./mcp-bot-access.ts";

const SERVERS = [
  { name: "notes", enabled: true },
  { name: "off", enabled: false },
  { name: "mine", enabled: true, bot: "ada" },
];

describe("effective access today", () => {
  it("gives a bot with no list every enabled server it may start", () => {
    expect(effectiveMcpNames({ id: "ada" }, SERVERS)).toEqual(["notes", "mine"]);
    expect(effectiveMcpNames({ id: "bo", mcpServers: null }, SERVERS)).toEqual(["notes"]);
  });

  it("keeps a bot with a list to it, and an empty list means none", () => {
    expect(effectiveMcpNames({ id: "bo", mcpServers: ["notes", "gone"] }, SERVERS)).toEqual(["notes"]);
    expect(effectiveMcpNames({ id: "bo", mcpServers: [] }, SERVERS)).toEqual([]);
    expect(effectiveMcpNames({ id: "bo", mcpServers: ["off"] }, SERVERS)).toEqual([]);
  });

  it("never gives a bot another bot's own server, even when its list names it", () => {
    expect(mcpServerOnForBot({ id: "bo", mcpServers: ["mine"] }, SERVERS[2]!)).toBe(false);
    expect(mcpServerOnForBot({ id: "ada", mcpServers: ["mine"] }, SERVERS[2]!)).toBe(true);
  });

  it("treats anything that is not a list as no list", () => {
    expect(usesFixedMcpList({ mcpServers: null })).toBe(false);
    expect(usesFixedMcpList({})).toBe(false);
    expect(usesFixedMcpList({ mcpServers: [] })).toBe(true);
    expect(mcpSelectionAllows({ mcpServers: "notes" as never }, { name: "x" })).toBe(true);
  });
});

const ABSENT_MEANS_ALL = [
  /[\w)\]]\??\.mcpServers\??\.includes\(/u,
  /!\s*(?:\w+\??\.)*(?:bot|sender|creator)\w*\.mcpServers\b(?!\s*\))/u,
  /\b(?:bot|sender)\w*\??\.mcpServers\s*(?:===?|!==?)\s*(?:null|undefined)/u,
  /\b(?:bot|sender)\w*\??\.mcpServers\s*\?\?/u,
];

/** File, then the reason each remaining use of a bot's list is not an access decision. */
const LIST_ONLY: Record<string, string> = {
  "server/routes/internal-mcp.ts": "adds a name to a list the bot already has, after usesFixedMcpList",
  "server/routes/bot-patch.ts": "compares the list a person is saving with the saved one",
  "server/routes/bots-create.ts": "copies a new bot's template list",
  "server/package-export.ts": "a package carries only the connections a bot's own list names",
  "server/share.ts": "a share names only the connections a bot's own list names",
  "server/team-setup-requests.ts": "shows the list a Chief proposes next to the saved one",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(?:ts|tsx)$/u.test(entry.name) && !/\.(?:test|d)\.tsx?$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.includes("node_modules") && !file.includes(`${join("server", "testing")}`));
}

describe("no second copy of the access rule", () => {
  it("keeps 'no list means every server' inside shared/mcp-bot-access.ts", () => {
    const root = join(import.meta.dirname, "..");
    const found: string[] = [];
    for (const dir of ["server", "shared", "src"]) {
      for (const file of sources(join(root, dir))) {
        const name = relative(root, file).split("\\").join("/");
        if (name === "shared/mcp-bot-access.ts" || name in LIST_ONLY) continue;
        readFileSync(file, "utf8").split("\n").forEach((line, index) => {
          if (ABSENT_MEANS_ALL.some((pattern) => pattern.test(line))) found.push(`${name}:${index + 1}: ${line.trim().slice(0, 140)}`);
        });
      }
    }
    expect(found).toEqual([]);
  });
});

const bot = (id: string, selection: McpBotSelection = {}, editable = true): McpAccessBot => ({ id, name: id.toUpperCase(), editable, ...selection });

/** The plan, or a failed test naming why it was refused. */
function planned(server: McpAccessServer, bots: readonly McpAccessBot[], request: McpAccessRequest, extra: { limit?: number; scriptMustWait?: boolean } = {}): McpAccessPlan {
  const result = planMcpBotAccess({ server, bots, request, limit: extra.limit ?? 20, scriptMustWait: extra.scriptMustWait ?? false });
  if (!result.ok) throw new Error(`refused: ${result.error}`);
  return result.value;
}

/** The state after applying a plan, with the server's flag. */
function applied(server: McpAccessServer, bots: readonly McpAccessBot[], plan: McpAccessPlan): { server: McpAccessServer; bots: McpAccessBot[] } {
  return { server: { ...server, ...(plan.optIn ? (plan.optIn.to ? { optIn: true } : { optIn: undefined }) : {}) }, bots: applyMcpBotPatches(bots, plan.patches) };
}

describe("selected-only servers", () => {
  const vinted = { name: "vinted", optIn: true };

  it("reaches a bot on every server only when the bot was picked for it", () => {
    expect(mcpSelectionAllows({}, vinted)).toBe(false);
    expect(mcpSelectionAllows({ mcpOptIns: ["vinted"] }, vinted)).toBe(true);
    expect(mcpSelectionAllows({ mcpOptIns: ["vinted"] }, { name: "notes" })).toBe(true);
  });

  it("ignores a grant beside a fixed list, and an explicit list that names it reaches it either way", () => {
    expect(mcpSelectionAllows({ mcpServers: ["notes"], mcpOptIns: ["vinted"] }, vinted)).toBe(false);
    expect(mcpSelectionAllows({ mcpServers: ["vinted"] }, vinted)).toBe(true);
    expect(mcpSelectionAllows({ mcpServers: ["vinted"] }, { name: "vinted" })).toBe(true);
  });

  it("is off for everyone while the server is off, and the stored selection does not change", () => {
    const ps = { id: "ps", mcpOptIns: ["vinted"] };
    expect(mcpServerOnForBot(ps, { ...vinted, enabled: false })).toBe(false);
    expect(mcpServerOnForBot(ps, { ...vinted, enabled: true })).toBe(true);
  });

  it("never treats a bot's own server as selected-only", () => {
    expect(mcpSelectionAllows({}, { name: "mine", optIn: true, bot: "ada" })).toBe(true);
  });
});

describe("the Personal Shopper example, with fake data", () => {
  const notes: McpAccessServer = { name: "notes" };
  const roster = () => [bot("ps"), bot("seller"), bot("coder", { mcpServers: ["github", "notes"] })];

  it("gives one bot the selected-only server and keeps everything else as it was", () => {
    let bots = roster();
    let server: McpAccessServer = { name: "vinted" };
    const pick = planned(server, bots, { mode: "selected", bots: ["ps"] });
    expect(pick.optIn).toEqual({ from: false, to: true });
    expect(pick.patches).toEqual([{ id: "ps", field: "mcpOptIns", from: null, to: ["vinted"] }]);
    expect(pick.gains).toEqual([]);
    ({ server, bots } = applied(server, bots, pick));

    const ps = bots[0]!;
    expect(usesFixedMcpList(ps)).toBe(false);
    const on = (target: McpAccessBot | McpBotSelection & { id?: string }, facts: McpAccessServer) => mcpServerOnForBot(target, { ...facts, enabled: true });
    expect(on(ps, server)).toBe(true);
    expect(on(bots[1]!, server), "an unselected current bot").toBe(false);
    expect(on(bots[2]!, server), "a bot with a fixed list").toBe(false);
    expect(newBotsGetMcpServer(undefined, server), "a bot created later").toBe(false);
    expect(mcpAccessState(server, bots)).toEqual({ kind: "selected", bots: 3, selected: 1 });

    const drive: McpAccessServer = { name: "drive" };
    const later = [...bots, bot("fresh")];
    expect(later.filter((candidate) => on(candidate, drive)).map((candidate) => candidate.id), "an ordinary server added later follows each bot's own policy").toEqual(["ps", "seller", "fresh"]);

    const off = (candidate: McpBotSelection & { id: string }) => mcpServerOnForBot(candidate, { ...server, enabled: false });
    expect(bots.some(off)).toBe(false);
    expect(on(ps, server), "switching it back on restores the selection").toBe(true);

    const all = planned(server, bots, { mode: "all" });
    ({ server, bots } = applied(server, bots, all));
    expect(server.optIn).toBeUndefined();
    expect(bots[2]!.mcpServers).toEqual(["github", "notes", "vinted"]);
    expect(bots[0]!.mcpOptIns).toBeUndefined();
    expect([...bots, bot("fresh")].every((candidate) => on(candidate, server))).toBe(true);
    expect(notes.optIn).toBeUndefined();
  });

  it("adds a selected-only server with nobody picked before it is switched on", () => {
    const bots = [bot("ps"), bot("coder", { mcpServers: ["vinted"] })];
    const plan = planned({ name: "vinted" }, bots, { mode: "none" });
    const next = applied({ name: "vinted" }, bots, plan);
    expect(next.server.optIn).toBe(true);
    expect(next.bots[1]!.mcpServers, "a reused name is cleared from a fixed list that still has it").toEqual([]);
    expect(next.bots.some((candidate) => mcpServerOnForBot(candidate, { ...next.server, enabled: true }))).toBe(false);
  });
});

describe("planMcpBotAccess", () => {
  const server: McpAccessServer = { name: "x" };

  it("refuses an empty selection, and bots sent with another mode", () => {
    expect(parseMcpAccessRequest({ mode: "selected", bots: [], fingerprint: "f" }).ok).toBe(false);
    expect(parseMcpAccessRequest({ mode: "selected", fingerprint: "f" }).ok).toBe(false);
    expect(parseMcpAccessRequest({ mode: "all", bots: ["a"], fingerprint: "f" }).ok).toBe(false);
    expect(parseMcpAccessRequest({ mode: "none", bots: [], fingerprint: "f" }).ok).toBe(false);
    expect(parseMcpAccessRequest({ mode: "none" }).ok, "a request without a fingerprint").toBe(false);
    expect(parseMcpAccessRequest({ mode: "selected", bots: ["a", "a"], fingerprint: "f" })).toEqual({ ok: true, value: { request: { mode: "selected", bots: ["a"] }, fingerprint: "f" } });
  });

  it("clears the server from every list and grant for No bots, and the row reads No bots", () => {
    const bots = [bot("a", { mcpServers: ["x", "y"] }), bot("b", { mcpOptIns: ["x", "z"] }), bot("c")];
    const plan = planned({ name: "x", optIn: true }, bots, { mode: "none" });
    const next = applied({ name: "x", optIn: true }, bots, plan);
    expect(next.bots.map((candidate) => [candidate.mcpServers, candidate.mcpOptIns])).toEqual([[["y"], undefined], [undefined, ["z"]], [undefined, undefined]]);
    expect(mcpAccessState(next.server, next.bots)).toEqual({ kind: "none", bots: 3 });
  });

  it("plans nothing the second time", () => {
    const bots = [bot("a", { mcpServers: ["y"] }), bot("b", { mcpOptIns: ["x"] }), bot("c"), bot("d", { mcpServers: ["x"] })];
    for (const request of [{ mode: "all" }, { mode: "none" }, { mode: "selected", bots: ["a", "c"] }] as McpAccessRequest[]) {
      const first = planned(server, bots, request);
      const next = applied(server, bots, first);
      expect(isEmptyMcpAccessPlan(planned(next.server, next.bots, request)), request.mode).toBe(true);
    }
  });

  it("refuses the whole request when a list would grow past the limit, or a bot cannot be changed", () => {
    const full = bot("a", { mcpServers: Array.from({ length: 3 }, (_, index) => `s${index}`) });
    const tight = planMcpBotAccess({ server, bots: [full, bot("b")], request: { mode: "all" }, limit: 3, scriptMustWait: false });
    expect(tight).toMatchObject({ ok: false, refusal: { kind: "limit", bots: ["a"] } });
    const locked = planMcpBotAccess({ server, bots: [bot("a"), bot("b", { mcpServers: [] }, false)], request: { mode: "all" }, limit: 20, scriptMustWait: false });
    expect(locked).toMatchObject({ ok: false, refusal: { kind: "not-editable", bots: ["b"] } });
    const untouched = planMcpBotAccess({ server, bots: [bot("a"), bot("b", { mcpServers: ["x"] }, false)], request: { mode: "all" }, limit: 20, scriptMustWait: false });
    expect(untouched.ok, "a bot that needs no change may be one the caller cannot edit").toBe(true);
    expect(planMcpBotAccess({ server, bots: [bot("a")], request: { mode: "selected", bots: ["ghost"] }, limit: 20, scriptMustWait: false })).toMatchObject({ ok: false, refusal: { kind: "unknown-bots" } });
  });

  it("refuses a server that belongs to a bot, a person or another computer, or that policy blocks", () => {
    for (const lock of ["owned", "person", "elsewhere", "policy"] as const) {
      expect(planMcpBotAccess({ server: { name: "x", locked: lock }, bots: [bot("a")], request: { mode: "all" }, limit: 20, scriptMustWait: false })).toMatchObject({ ok: false, refusal: { kind: "locked", lock } });
    }
  });

  it("lets a local script narrow while a bot is working, never widen", () => {
    const bots = [bot("a", { mcpServers: ["x"] }), bot("b")];
    expect(planMcpBotAccess({ server: { name: "x", optIn: true }, bots, request: { mode: "none" }, limit: 20, scriptMustWait: true }).ok).toBe(true);
    expect(planMcpBotAccess({ server: { name: "x", optIn: true }, bots, request: { mode: "selected", bots: ["b"] }, limit: 20, scriptMustWait: true })).toMatchObject({ ok: false, refusal: { kind: "busy" } });
    expect(planMcpBotAccess({ server: { name: "x", optIn: true }, bots, request: { mode: "all" }, limit: 20, scriptMustWait: true })).toMatchObject({ ok: false, refusal: { kind: "busy" } });
    const selected = [bot("a", { mcpOptIns: ["x"] })];
    expect(planMcpBotAccess({ server: { name: "x", optIn: true }, bots: selected, request: { mode: "all" }, limit: 20, scriptMustWait: true })).toMatchObject({ ok: false, refusal: { kind: "busy" } });
  });

  it("restores the legacy state on undo: new bots inherit the server and a fixed list leaves it out", () => {
    const legacy = [bot("a"), bot("b", { mcpServers: ["y"] })];
    const plan = planned(server, legacy, { mode: "selected", bots: ["a"] });
    const next = applied(server, legacy, plan);
    const back = applied(next.server, next.bots, invertMcpAccessPlan(plan));
    expect(back.server.optIn).toBeUndefined();
    expect(back.bots).toEqual(legacy);
    expect(mcpAccessState(back.server, back.bots)).toMatchObject({ kind: "most", withoutIt: ["b"] });
  });

  it("describes a server some bots narrowed on their own as most bots", () => {
    expect(mcpAccessState({ name: "x" }, [bot("a"), bot("b", { mcpServers: [] }), bot("c", { mcpServers: ["x"] })])).toEqual({ kind: "most", bots: 3, selected: 2, withoutIt: ["b"] });
    expect(mcpAccessState({ name: "x" }, [bot("a"), bot("c", { mcpServers: ["x"] })])).toEqual({ kind: "all", bots: 2 });
  });

  it("hashes the same state the same way and a changed state differently", () => {
    const a = mcpAccessSnapshot({ enabled: true }, [bot("b"), bot("a", { mcpServers: ["x"] })]);
    expect(mcpAccessSnapshot({ enabled: true }, [bot("a", { mcpServers: ["x"] }), bot("b")])).toBe(a);
    expect(mcpAccessSnapshot({ enabled: false }, [bot("b"), bot("a", { mcpServers: ["x"] })])).not.toBe(a);
    expect(mcpAccessSnapshot({ enabled: true, optIn: true }, [bot("b"), bot("a", { mcpServers: ["x"] })])).not.toBe(a);
    expect(mcpAccessSnapshot({ enabled: true }, [bot("b", { mcpOptIns: ["x"] }), bot("a", { mcpServers: ["x"] })])).not.toBe(a);
  });
});

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("a change from one server's row leaves every other server alone", () => {
  const NAMES = ["a", "b", "c", "d", "x"];
  const LATER = [{ name: "later-ordinary" }, { name: "later-selected", optIn: true }];

  it("keeps each bot's access to every other server, present or added later, and its choice of list", () => {
    const random = lcg(20260101);
    const pickSome = () => NAMES.filter(() => random() < 0.5);
    let modes = 0;
    for (let round = 0; round < 300; round += 1) {
      const bots: McpAccessBot[] = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, index) => {
        const fixed = random() < 0.5;
        return bot(`bot${index}`, fixed ? { mcpServers: pickSome() } : random() < 0.5 ? { mcpOptIns: pickSome() } : {});
      });
      const servers = NAMES.map((name) => ({ name, ...(random() < 0.4 ? { optIn: true } : {}) }));
      const target = servers.find((server) => server.name === "x")!;
      const request: McpAccessRequest = [{ mode: "all" }, { mode: "none" }, { mode: "selected", bots: bots.filter(() => random() < 0.5).map((candidate) => candidate.id).concat(bots[0]!.id) }][Math.floor(random() * 3)] as McpAccessRequest;
      const result = planMcpBotAccess({ server: target, bots, request, limit: 20, scriptMustWait: false });
      expect(result.ok, JSON.stringify({ bots, request })).toBe(true);
      if (!result.ok) continue;
      modes += 1;
      const after = applyMcpBotPatches(bots, result.value.patches);
      bots.forEach((before, index) => {
        const next = after[index]!;
        expect(usesFixedMcpList(next), `${before.id} keeps its choice of list`).toBe(usesFixedMcpList(before));
        for (const other of [...servers.filter((server) => server !== target), ...LATER]) {
          expect(mcpSelectionAllows(next, other), `${before.id} → ${other.name}`).toBe(mcpSelectionAllows(before, other));
        }
      });
    }
    expect(modes).toBe(300);
  });
});

describe("saving a bot's own selection", () => {
  const servers = [{ name: "notes", enabled: true }, { name: "docs", enabled: true }, { name: "vinted", enabled: true, optIn: true }];

  it("flags a save that lets a bot use a server it could not use, selected-only ones included", () => {
    expect(mcpSelectionWidens({ mcpServers: ["notes"] }, { mcpServers: ["notes", "docs"] }, servers)).toBe(true);
    expect(mcpSelectionWidens({ mcpServers: ["notes", "docs"] }, { mcpServers: ["notes"] }, servers)).toBe(false);
    expect(mcpSelectionWidens({ mcpServers: ["notes"] }, {}, servers), "going back to every server").toBe(true);
    expect(mcpSelectionWidens({}, { mcpServers: ["notes", "docs"] }, servers), "every server to a list of ordinary ones").toBe(false);
    expect(mcpSelectionWidens({}, { mcpServers: ["vinted"] }, servers), "every server to a list naming a selected-only one").toBe(true);
    expect(mcpSelectionWidens({}, { mcpOptIns: ["vinted"] }, servers)).toBe(true);
    expect(mcpSelectionWidens({ mcpOptIns: ["vinted"] }, {}, servers)).toBe(false);
  });

  it("finds a first list built from an older read by the selected-only server that slips in with another change", () => {
    const facts = [{ name: "notes", enabled: true }, { name: "docs", enabled: true }, { name: "vinted", enabled: true, optIn: true }];
    expect(mcpFirstListIsStale({}, facts, ["notes", "vinted"]), "docs was switched off on a page that still showed vinted on").toBe(true);
    expect(mcpFirstListIsStale({}, facts, ["notes", "docs", "vinted"]), "vinted alone was switched on").toBe(false);
    expect(mcpFirstListIsStale({}, facts, ["notes"]), "docs alone was switched off").toBe(false);
    expect(mcpFirstListIsStale({}, facts, []), "every server was switched off").toBe(false);
    expect(mcpFirstListIsStale({ mcpOptIns: ["vinted"] }, facts, ["notes", "vinted"]), "the bot was picked for vinted").toBe(false);
    expect(mcpFirstListIsStale({ mcpServers: ["docs"] }, facts, ["notes", "vinted"]), "the bot has a list already").toBe(false);
  });

  it("keeps a bot on every server when a selected-only server is ticked, and converts only for an ordinary one", () => {
    const ps = { id: "ps" };
    expect(mcpPickerToggle(ps, servers, "vinted")).toEqual({ mcpOptIns: ["vinted"] });
    expect(mcpPickerToggle({ id: "ps", mcpOptIns: ["vinted"] }, servers, "vinted")).toEqual({ mcpOptIns: null });
    expect(mcpPickerToggle({ id: "ps", mcpOptIns: ["vinted"] }, servers, "docs")).toEqual({ mcpServers: ["notes", "vinted"], mcpOptIns: null });
    expect(mcpPickerToggle({ id: "ps", mcpServers: ["notes"] }, servers, "vinted")).toEqual({ mcpServers: ["notes", "vinted"] });
    expect(mcpPickerToggle({ id: "ps", mcpServers: ["notes", "vinted"] }, servers, "notes")).toEqual({ mcpServers: ["vinted"] });
  });

  it("moves the selected-only names of a list into grants when the bot goes back to every server", () => {
    expect(mcpPickerUseAll({ mcpServers: ["notes", "vinted"] }, servers)).toEqual({ mcpServers: null, mcpOptIns: ["vinted"] });
    expect(mcpPickerUseAll({ mcpServers: ["notes"] }, servers)).toEqual({ mcpServers: null, mcpOptIns: null });
  });
});

describe("who may be affected and what the bot picker keeps", () => {
  const server: McpAccessServer = { name: "vinted", optIn: true };
  const bots = (editable: Record<string, boolean> = {}, visible: Record<string, boolean> = {}): McpAccessBot[] => [
    { id: "ada", name: "Ada", editable: editable.ada ?? true, ...(visible.ada === false ? { visible: false } : {}) },
    { id: "ben", name: "Ben", editable: editable.ben ?? true, ...(visible.ben === false ? { visible: false } : {}), mcpServers: ["notes"] },
    { id: "cy", name: "Cy", editable: editable.cy ?? true, ...(visible.cy === false ? { visible: false } : {}), mcpOptIns: ["vinted"] },
  ];
  const plan = (input: Partial<Parameters<typeof planMcpBotAccess>[0]> & { bots: McpAccessBot[] }) =>
    planMcpBotAccess({ server, request: { mode: "all" }, limit: 50, scriptMustWait: false, ...input });

  it("needs permission over a bot that only gains the server because the flag moved, with no write to its record", () => {
    const result = plan({ bots: bots({ ada: false }) });
    expect(result).toMatchObject({ ok: false, refusal: { kind: "not-editable", bots: ["ada"] } });
    const allowed = plan({ bots: bots({ ada: true }) });
    expect(allowed.ok && allowed.value.patches.map((patch) => patch.id)).not.toContain("ada");
    expect(allowed.ok && allowed.value.gains).toContain("ada");
  });

  it("needs permission over a bot that only loses the server by the flag, too", () => {
    const result = plan({ server: { name: "vinted" }, request: { mode: "none" }, bots: [{ id: "ada", name: "Ada", editable: false }] });
    expect(result).toMatchObject({ ok: false, refusal: { kind: "not-editable", bots: ["ada"] } });
  });

  it("names no bot the caller cannot see, in the message or in the list of bots", () => {
    const result = plan({ bots: bots({ ada: false, ben: false }, { ada: false }) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).not.toContain("Ada");
    expect(result.error).not.toContain("Ben");
    expect(result.refusal).toMatchObject({ kind: "not-editable", bots: ["ben"] });
    const seen = plan({ bots: bots({ ben: false }) });
    expect(!seen.ok && seen.error).toContain("Ben");
  });

  it("re-checks a plan that was not made from a request, with the same rule", () => {
    const inverse = invertMcpAccessPlan({ optIn: { from: false, to: true }, patches: [], gains: [], losses: ["ada"] });
    expect(mcpPlanRefusal(inverse, bots({ ada: false }), false)).toMatchObject({ kind: "not-editable" });
    expect(mcpPlanRefusal(inverse, bots(), true)).toMatchObject({ kind: "busy" });
    expect(mcpPlanRefusal(inverse, bots(), false)).toBeNull();
    expect(mcpPlanRefusal({ optIn: null, patches: [], gains: ["gone"], losses: [] }, bots(), false)).toMatchObject({ kind: "unknown-bots" });
  });

  it("keeps selected but switched-off servers when an inheriting bot gets a fixed list", () => {
    const servers = [{ name: "notes", enabled: true }, { name: "docs", enabled: true }, { name: "vinted", enabled: false, optIn: true }, { name: "mail", enabled: false, optIn: true }, { name: "archive", enabled: false }];
    const bot = { id: "ps", mcpOptIns: ["vinted"] };
    expect(mcpPickerToggle(bot, servers, "docs")).toEqual({ mcpServers: ["notes", "vinted", "archive"], mcpOptIns: null });
    expect(mcpPickerToggle(bot, servers, "notes")).toEqual({ mcpServers: ["docs", "vinted", "archive"], mcpOptIns: null });
  });
});
