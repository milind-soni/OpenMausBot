// A build without selected-only servers must keep one closed. It does so because its stored-entry schemas are strict and
// every reader skips an entry that fails them. These copies are those schemas and readers as released before `optIn`
// (server/mcp-registry.ts, server/config.ts); if the current strict schemas or the skip-on-failure readers change,
// docs/custom-mcp-servers.md's downgrade steps have to be revisited.
import { z } from "zod";
import { describe, expect, it } from "vitest";

import { customMcpServers, type AppConfig } from "./config.ts";
import { listMcpServers, parseStoredMcpServer } from "./mcp-registry.ts";

const runsOn = z.object({ environmentId: z.string(), label: z.string() }).strict();
const earlierStdio = z.object({
  type: z.literal("stdio").optional(), command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(), resultBudget: z.number().optional(), runsOn: runsOn.optional(), apps: z.boolean().optional(), bot: z.string().optional(),
}).strict();
const earlierRemote = z.object({
  type: z.enum(["http", "sse"]).optional(), url: z.string().min(1), headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(), resultBudget: z.number().optional(), runsOn: runsOn.optional(), apps: z.boolean().optional(), bot: z.string().optional(),
}).strict();

const earlierParse = (raw: unknown) => (raw && typeof raw === "object" && ("url" in raw) ? earlierRemote : earlierStdio).safeParse(raw);
const earlierMounted = (servers: Record<string, unknown>) => Object.entries(servers).flatMap(([name, raw]) => {
  const parsed = earlierParse(raw);
  return parsed.success && parsed.data.enabled !== false && !parsed.data.runsOn ? [name] : [];
});
const earlierListed = (servers: Record<string, unknown>) => Object.entries(servers).flatMap(([name, raw]) => (earlierParse(raw).success ? [name] : []));

const SERVERS = {
  notes: { command: "npx", args: ["notes-mcp"], enabled: true },
  vinted: { command: "npx", args: ["vinted-mcp"], enabled: true, optIn: true },
  hosted: { type: "http", url: "https://hosted.example/mcp", enabled: true, optIn: true },
};

describe("a build without selected-only servers, started on data this build wrote", () => {
  it("reads every ordinary entry this build writes, so default behavior and a downgrade of plain data are unchanged", () => {
    const ordinary = { notes: { command: "npx", args: ["notes-mcp"], enabled: true }, hosted: { type: "http", url: "https://hosted.example/mcp", headers: { Authorization: "k" }, enabled: false } };
    for (const [name, raw] of Object.entries(ordinary)) {
      const current = parseStoredMcpServer(name, raw);
      expect(current.ok, name).toBe(true);
      expect(earlierParse(current.ok ? current.server : null).success, `${name} as the current build stores it`).toBe(true);
    }
  });

  it("refuses an entry left unfinished by an interrupted selection, with or without the flag, so it is neither listed nor mounted", () => {
    const unfinished = { command: "npx", args: ["vinted-mcp"], enabled: false, optIn: true, accessPending: true };
    const markedOnly = { command: "npx", args: ["vinted-mcp"], enabled: false, accessPending: true };
    expect(parseStoredMcpServer("vinted", unfinished).ok).toBe(true);
    expect(earlierParse(unfinished).success).toBe(false);
    expect(earlierParse(markedOnly).success).toBe(false);
    expect(earlierMounted({ vinted: unfinished, notes: SERVERS.notes })).toEqual(["notes"]);
    expect(earlierListed({ vinted: unfinished, notes: SERVERS.notes })).toEqual(["notes"]);
  });
});

describe("a build without selected-only servers, started on data that has one", () => {
  it("refuses the whole entry, so it is neither listed nor mounted for any bot", () => {
    expect(earlierParse(SERVERS.vinted).success).toBe(false);
    expect(earlierParse(SERVERS.hosted).success).toBe(false);
    expect(earlierParse(SERVERS.notes).success).toBe(true);
    expect(earlierMounted(SERVERS)).toEqual(["notes"]);
    expect(earlierListed(SERVERS)).toEqual(["notes"]);
  });

  it("is what the current build does with entries it cannot parse, so the earlier readers still skip rather than guess", () => {
    expect(parseStoredMcpServer("vinted", { ...SERVERS.vinted, optIn: false }).ok).toBe(false);
    const cfg = { mcpServers: { ...SERVERS, broken: { command: "x", optIn: "maybe" } } } as unknown as AppConfig;
    expect(listMcpServers(cfg.mcpServers).map((server) => server.name)).toEqual(["notes", "vinted", "hosted"]);
    expect(Object.keys(customMcpServers(cfg, { id: "any", mcpOptIns: ["vinted", "hosted"] }))).toEqual(["notes", "vinted", "hosted"]);
  });

  it("closes the server for every bot when switched off first, whichever way the earlier build reads the entry", () => {
    const switchedOff = { ...SERVERS.vinted, enabled: false };
    expect(earlierMounted({ vinted: switchedOff })).toEqual([]);
    expect(Object.keys(customMcpServers({ mcpServers: { vinted: switchedOff } } as unknown as AppConfig, { id: "any", mcpOptIns: ["vinted"] }))).toEqual([]);
  });
});
