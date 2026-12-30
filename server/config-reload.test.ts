import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type BoxBroker } from "./bot-box/box.ts";
import { brokerRemoteMcp, forgetBrokeredMcp } from "./bot-box/broker-mcp.ts";
import { DATA_DIR, engineLaunches, instanceConfigs, loadConfig, type AppConfig } from "./config.ts";
import { formatConfigReloadLog, installConfigReloadSignal, jsonErrorMessage, jsonErrorOffset, reloadConfig, RESTART_SECTIONS } from "./config-reload.ts";

const FILE = join(DATA_DIR, "config.json");
const SECRET = "sk-test-do-not-show-9f2c";
const write = (value: unknown) => writeFileSync(FILE, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
const reload = (cfg: AppConfig) => reloadConfig({ cfg, read: () => readFileSync(FILE, "utf8"), load: loadConfig, engines: (config) => engineLaunches(instanceConfigs(config)) });

beforeEach(() => mkdirSync(DATA_DIR, { recursive: true }));
afterEach(() => rmSync(FILE, { force: true }));

describe("reloadConfig", () => {
  it("tells the suggestions engine of a hand-edited level, and of no other edit", () => {
    write({ features: { suggestions: "fewer" } });
    const cfg = loadConfig();
    let told = 0;
    const again = () => reloadConfig({ cfg, read: () => readFileSync(FILE, "utf8"), load: loadConfig, engines: (config) => engineLaunches(instanceConfigs(config)), suggestionsSaved: () => { told += 1; } });
    write({ features: { suggestions: "fewer", suggestedReplies: false } });
    expect(again().ok).toBe(true);
    expect(told).toBe(0);
    write({ features: { suggestions: "more", suggestedReplies: false } });
    again();
    expect(told).toBe(1);
    write({});
    again();
    expect(told).toBe(2);
  });

  it("applies a hand edit to the settings every request reads, in place, and drops a section the file no longer has", () => {
    write({ rooms: { turnTimeoutMinutes: 5 }, everyBotRules: "Be brief.", memory: { tidyHour: 3 } });
    const cfg = loadConfig();
    const same = cfg;
    write({ rooms: { turnTimeoutMinutes: 30 }, memory: { tidyHour: 3 }, threadTitles: { followUp: true } });
    expect(reload(cfg)).toEqual({ ok: true, applied: ["everyBotRules", "rooms", "threadTitles"], restart: [] });
    expect(cfg).toBe(same);
    expect(cfg.rooms?.turnTimeoutMinutes).toBe(30);
    expect(cfg.threadTitles).toEqual({ followUp: true });
    expect(Object.hasOwn(cfg, "everyBotRules")).toBe(false);
    expect(reload(cfg)).toEqual({ ok: true, applied: [], restart: [] });
  });

  it("keeps the running settings when the JSON is broken, and says where in words that never quote the file", () => {
    write({ everyBotRules: "Be brief.", anthropic: { key: SECRET } });
    const cfg = loadConfig();
    const before = structuredClone(cfg);
    // Each of V8's messages for these quotes the file or names no line; the reply must do neither.
    const broken = [
      `{\n  "everyBotRules": "Be brief.",\n  "anthropic": { "key": "${SECRET}" },\n}\n`,
      `{\n  "everyBotRules": "Be brief."\n  "anthropic": { "key": ${SECRET} }\n}\n`,
      `{\n  "anthropic": { "key": "${SECRET}`,
    ];
    const results = broken.map((text) => { write(text); return reload(cfg); });
    expect(results).toEqual([
      { ok: false, code: "json", error: "config.json line 4, column 1: unexpected } (a comma before it may be extra)" },
      { ok: false, code: "json", error: "config.json line 3, column 3: unexpected quote (a comma before it may be missing)" },
      { ok: false, code: "json", error: "config.json line 2, column 50: the file ends before the settings do (a } or ] may be missing)" },
    ]);
    for (const result of results) expect(JSON.stringify(result)).not.toContain(SECRET.slice(3, 10));
    expect(cfg).toEqual(before);
  });

  it("keeps the running settings on a setting the schema refuses, and names the field", () => {
    write({ rooms: { turnTimeoutMinutes: 5 } });
    const cfg = loadConfig();
    write({ rooms: { turnTimeoutMinutes: 99_999 }, anthropic: { key: SECRET } });
    const result = reload(cfg);
    expect(result).toMatchObject({ ok: false, code: "schema" });
    expect(result.ok ? "" : result.error).toMatch(/^config\.json: rooms\.turnTimeoutMinutes /);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(cfg.rooms?.turnTimeoutMinutes).toBe(5);
  });

  it("says when there is no file, and makes none", () => {
    const cfg = loadConfig();
    expect(reload(cfg)).toEqual({ ok: false, code: "missing", error: "There is no config.json on this computer yet." });
    expect(() => readFileSync(FILE)).toThrow();
  });

  it("holds back sections a save changes with more than the value, and the engines, until a restart", () => {
    write({ everyBotRules: "Be brief." });
    const cfg = loadConfig();
    const before = structuredClone(cfg);
    write({
      everyBotRules: "Be kind.",
      signIn: { admins: ["boss@example.test"] },
      features: { browser: false },
      instances: { claude: { driver: "claude", enabled: true } },
    });
    expect(reload(cfg)).toEqual({ ok: true, applied: ["everyBotRules"], restart: ["features", "instances", "signIn"] });
    expect(cfg.signIn).toEqual(before.signIn);
    expect(cfg.instances).toEqual(before.instances);
    expect(cfg.features).toEqual(before.features);
    expect(cfg.everyBotRules).toBe("Be kind.");
  });

  it("applies a feature switch that closes nothing", () => {
    write({ features: { browser: true } });
    const cfg = loadConfig();
    write({ features: { browser: true, showToolCalls: true } });
    expect(reload(cfg)).toMatchObject({ ok: true, applied: ["features"], restart: [] });
    expect(cfg.features).toMatchObject({ browser: true, showToolCalls: true });
  });

  it("lists sections the app reads only at start or changes with side effects", () => {
    for (const section of ["instances", "signIn", "browserEngine", "browserProfiles", "localVm", "box", "customDomain", "cliStartup"]) expect(RESTART_SECTIONS.has(section), section).toBe(true);
    for (const section of ["rooms", "everyBotRules", "memory", "threadTitles", "mcpServers"]) expect(RESTART_SECTIONS.has(section), section).toBe(false);
  });
});

describe("jsonErrorOffset", () => {
  it("agrees with JSON.parse on what is valid", () => {
    const samples = [
      "{}", "[]", '{"a":1}', '{"a": [1, 2.5, -3e2, true, false, null, "x\\u00e9\\n"]}', " \n{ }\n ", "0", '"\\/"',
      "", "{", '{"a":1,}', "[1,]", '{"a" 1}', "{a:1}", '{"a":01}', '{"a":1.}', '{"a":"\\x"}', '{"a":"\t"}', '{"a":tru}', '{"a":1} x', "[1 2]", "-", "1e", '{"a":"\\u12"}',
    ];
    for (const text of samples) {
      let valid = true;
      try { JSON.parse(text); } catch { valid = false; }
      expect(jsonErrorOffset(text) === -1, JSON.stringify(text)).toBe(valid);
    }
  });

  it("points at the first character JSON stops at", () => {
    expect(jsonErrorOffset('{"a":1,}')).toBe(7);
    expect(jsonErrorOffset("[1 2]")).toBe(3);
    expect(jsonErrorMessage('{\n  "a": 1\n  "b": 2\n}')).toBe("config.json line 3, column 3: unexpected quote (a comma before it may be missing)");
  });
});

describe("installConfigReloadSignal and formatConfigReloadLog", () => {
  it("formats summaries cleanly without leaking secrets", () => {
    expect(formatConfigReloadLog({ ok: true, applied: ["everyBotRules"], restart: [] })).toBe("config: reloaded (applied everyBotRules)");
    expect(formatConfigReloadLog({ ok: true, applied: [], restart: ["instances"] })).toBe("config: reloaded (restart required for instances)");
    expect(formatConfigReloadLog({ ok: true, applied: ["rooms"], restart: ["instances", "signIn"] })).toBe("config: reloaded (applied rooms; restart required for instances, signIn)");
    expect(formatConfigReloadLog({ ok: true, applied: [], restart: [] })).toBe("config: reload found no changes");
    expect(formatConfigReloadLog({ ok: false, code: "json", error: "config.json line 2, column 3: unexpected quote" })).toBe(
      "config: reload ignored (json: config.json line 2, column 3: unexpected quote); keeping the last working settings",
    );
    const schemaLog = formatConfigReloadLog({ ok: false, code: "schema", error: `openaiCompat.headers.Authorization: invalid placeholder {${SECRET}}` });
    expect(schemaLog).toBe("config: reload ignored (schema: config.json schema validation failed); keeping the last working settings");
    expect(schemaLog).not.toContain(SECRET);
    expect(formatConfigReloadLog({ ok: false, code: "missing", error: "There is no config.json on this computer yet." })).toBe(
      "config: reload ignored (missing: config.json missing); keeping the last working settings",
    );
    expect(formatConfigReloadLog({ ok: false, code: "unreadable", error: `EACCES: ${SECRET}` })).toBe(
      "config: reload ignored (unreadable: config.json unreadable); keeping the last working settings",
    );
  });

  it("reloads config.json on SIGHUP on POSIX, skips restart-only/broken files, and unregisters cleanly", () => {
    write({ everyBotRules: "Be brief." });
    const cfg = loadConfig();
    const signals = new EventEmitter();
    const logs: string[] = [];
    let changedCalls = 0;
    const dispose = installConfigReloadSignal({
      cfg,
      file: FILE,
      load: loadConfig,
      engines: (config) => engineLaunches(instanceConfigs(config)),
      changed: () => { changedCalls += 1; },
      log: (line) => logs.push(line),
      platform: "linux",
      signals: signals as unknown as NodeJS.Process,
    });
    expect(signals.listenerCount("SIGHUP")).toBe(1);

    write({ everyBotRules: "Be concise.", rooms: { turnTimeoutMinutes: 15 } });
    signals.emit("SIGHUP");
    expect(cfg.everyBotRules).toBe("Be concise.");
    expect(cfg.rooms?.turnTimeoutMinutes).toBe(15);
    expect(changedCalls).toBe(1);
    expect(logs.at(-1)).toBe("config: reloaded (applied everyBotRules, rooms)");

    // No-op reload leaves changed() uncalled.
    signals.emit("SIGHUP");
    expect(changedCalls).toBe(1);
    expect(logs.at(-1)).toBe("config: reload found no changes");

    // Restart-only section changes log what needs a restart without calling changed().
    write({ everyBotRules: "Be concise.", rooms: { turnTimeoutMinutes: 15 }, instances: { claude: { driver: "claude", enabled: true } } });
    signals.emit("SIGHUP");
    expect(changedCalls).toBe(1);
    expect(logs.at(-1)).toBe("config: reloaded (restart required for instances)");

    // Schema validation error uses fixed safe text without leaking credential-bearing values (e.g. header placeholders).
    write({ everyBotRules: "Be concise.", rooms: { turnTimeoutMinutes: 15 }, openaiCompat: { customHeaders: { Authorization: `{${SECRET}}` } } });
    signals.emit("SIGHUP");
    expect(changedCalls).toBe(1);
    expect(logs.at(-1)).toBe("config: reload ignored (schema: config.json schema validation failed); keeping the last working settings");
    expect(logs.at(-1)).not.toContain(SECRET);

    // Invalid JSON keeps the last working settings and never leaks secrets.
    write(`{"anthropic": {"key": "${SECRET}"}\n "everyBotRules": "oops"}`);
    signals.emit("SIGHUP");
    expect(changedCalls).toBe(1);
    expect(cfg.everyBotRules).toBe("Be concise.");
    expect(logs.at(-1)).toContain("config: reload ignored (json:");
    expect(logs.at(-1)).not.toContain(SECRET);

    dispose();
    expect(signals.listenerCount("SIGHUP")).toBe(0);
  });

  it("catches errors thrown by listeners and registers nothing on win32", () => {
    write({ everyBotRules: "Initial." });
    const cfg = loadConfig();
    const signals = new EventEmitter();
    const logs: string[] = [];
    const disposeWin = installConfigReloadSignal({
      cfg, file: FILE, load: loadConfig, engines: () => ({}), changed: () => {}, platform: "win32", signals: signals as unknown as NodeJS.Process,
    });
    expect(signals.listenerCount("SIGHUP")).toBe(0);
    disposeWin();

    const dispose = installConfigReloadSignal({
      cfg,
      file: FILE,
      load: loadConfig,
      engines: () => ({}),
      changed: () => { throw new Error(`boom: ${SECRET}`); },
      log: (line) => logs.push(line),
      platform: "linux",
      signals: signals as unknown as NodeJS.Process,
    });
    write({ everyBotRules: "Updated." });
    expect(() => signals.emit("SIGHUP")).not.toThrow();
    expect(logs.at(-1)).toBe("config: reload failed (Error)");
    expect(logs.at(-1)).not.toContain(SECRET);
    dispose();
  });

  it("revokes brokered MCP grants when reload changes or removes a server, including via SIGHUP", () => {
    const notion = { type: "http" as const, url: "https://mcp.notion.example/mcp", headers: { Authorization: `Bearer ${SECRET}` } };
    const extra = { type: "http" as const, url: "https://mcp.other.example/mcp", headers: { Authorization: "Bearer other" } };
    write({ mcpServers: { notion } });
    const cfg = loadConfig();
    const revoked: string[] = [];
    const liveTokens = new Set<string>();
    let seq = 0;
    const broker = {
      port: 18080,
      mintForThread: () => {
        const token = `omb_t0_test_${++seq}`;
        liveTokens.add(token);
        return { token };
      },
      touchThread: () => 0,
      revoke: (token: string) => {
        revoked.push(token);
        return liveTokens.delete(token);
      },
      revokeThread: () => 0,
      lookup: (token: string) => ({ ok: liveTokens.has(token) }),
    } as unknown as BoxBroker;
    try {
      brokerRemoteMcp({ notion }, { botId: "b1", threadId: "t1" }, broker);
      expect(liveTokens.size).toBe(1);

      // Unrelated edits and adding another server keep the unchanged server's grant alive.
      write({ everyBotRules: "Be concise.", mcpServers: { notion, extra } });
      expect(reload(cfg)).toEqual({ ok: true, applied: ["everyBotRules", "mcpServers"], restart: [] });
      expect(revoked).toEqual([]);

      // Grant-neutral edits (such as resultBudget) apply without revoking the active token.
      write({ everyBotRules: "Be concise.", mcpServers: { notion: { ...notion, resultBudget: 8000 }, extra } });
      expect(reload(cfg)).toEqual({ ok: true, applied: ["mcpServers"], restart: [] });
      expect(revoked).toEqual([]);

      // Rotating headers revokes the old token.
      write({ everyBotRules: "Be concise.", mcpServers: { notion: { ...notion, headers: { Authorization: "Bearer rotated" } }, extra } });
      expect(reload(cfg)).toEqual({ ok: true, applied: ["mcpServers"], restart: [] });
      expect(revoked).toEqual(["omb_t0_test_1"]);

      // Re-minting then removing via SIGHUP also revokes the grant.
      brokerRemoteMcp({ notion: { ...notion, headers: { Authorization: "Bearer rotated" } } }, { botId: "b1", threadId: "t1" }, broker);
      const signals = new EventEmitter();
      const dispose = installConfigReloadSignal({
        cfg, file: FILE, load: loadConfig, engines: () => ({}), changed: () => {}, log: () => {}, platform: "linux", signals: signals as unknown as NodeJS.Process,
      });
      write({ everyBotRules: "Be concise.", mcpServers: { extra } });
      signals.emit("SIGHUP");
      expect(revoked).toEqual(["omb_t0_test_1", "omb_t0_test_2"]);
      dispose();
    } finally {
      forgetBrokeredMcp();
    }
  });
});
