// The Claude driver's half of prompt-cache keep-warm: one tool-less request forked from a live session.
//
// Design ported from Cache Tax (MIT, Copyright (c) 2026 Karan Bansal,
// https://github.com/karanb192/claude-code-mods): after an idle stretch it
// sends ONE fork over the session's transcript with a fixed one-line prompt,
// so the provider re-reads the cached prefix (and refreshes its lifetime)
// instead of the next real message re-writing all of it.
//
// A cache hit needs a byte-identical prefix (tools, system prompt, messages), so the ping relaunches with the live
// process's exact launch contract, resuming a fork of the session that is never written (the SDK's `resume`,
// `forkSession`, `persistSession: false`). Tools stay declared but none can run: a PreToolUse hook denies every call, and
// so does the fork's permission callback.
//
// The CLI starts every command server it is given, before any tool call, and the bot's own servers are among them (the
// tool list is part of the prefix). So a fork runs where the bot's turns run: in the bot box where that is on, with the
// same plan a turn gets (forkSpawnOptions).
import { writeSubagentMemory } from "./claude-project-memory.ts";
import { claudeCostSnapshot, readCostHistory, restoredCostBase, turnCostFromRunningTotal, type ClaudeCostSnapshot } from "./claude-cost-history.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CacheWarmPingResult } from "../contracts.ts";
import type { CliSpawnOptions } from "../procs.ts";
import { ASK_SERVER, claudeAskServer } from "./claude-asks.ts";
import { loadClaudeSdk, runClaudeOnce, type ClaudeQueryOptions } from "./claude-sdk.ts";
import { USAGE_LIMIT } from "./retry.ts";

export const KEEP_WARM_PROMPT = "Reply with the single word: warm";
export const KEEP_WARM_TIMEOUT_MS = 120_000;

/** A live process's launch contract, kept in memory only (it holds the turn's credentials). */
export interface KeepWarmContract {
  /** The CLI path the SDK is given. */
  executable: string;
  /** The query's launch options (environment, model, tools, permission mode, system prompt), without callbacks. */
  options: ClaudeQueryOptions;
  cwd: string;
  system: string | null;
  /** The project memory folded into the launch prompt, for the fork's `--append-subagent-system-prompt-file`. */
  subagentSystem?: string;
  /** The MCP servers, written to a private file named on argv. */
  mcpServers: Record<string, unknown> | null;
  settings: Record<string, unknown> | null;
  /** The turn's tool selection, which decides whether the question tool is listed. */
  toolScope: unknown;
  /** The hook token's folder, put in the box read-only as a turn's is. */
  hookTokenDir: string | null;
}

/** `persist`: the fork is kept as a session of its own (a summary the conversation moves to), not thrown away. */
export function keepWarmOptions(contract: Pick<KeepWarmContract, "options">, files: { sessionId: string; settingsPath: string; mcpConfigPath?: string | null; subagentPromptPath?: string | null }, persist = false): ClaudeQueryOptions {
  const { env: _env, ...options } = contract.options;
  return {
    ...options,
    ...((files.mcpConfigPath || files.subagentPromptPath) ? { extraArgs: { ...options.extraArgs, ...(files.mcpConfigPath ? { "mcp-config": files.mcpConfigPath } : {}), ...(files.subagentPromptPath ? { "append-subagent-system-prompt-file": files.subagentPromptPath } : {}) } } : {}),
    settings: files.settingsPath,
    resume: files.sessionId,
    forkSession: true,
    ...(persist ? {} : { persistSession: false }),
  };
}

/** Hooks never enter the request prefix. */
export function keepWarmSettings(settings: Record<string, unknown> | null, denyCommand: string): Record<string, unknown> {
  const { hooks: _harnessHooks, ...rest } = settings ?? {};
  return {
    ...rest,
    hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: denyCommand, timeout: 10 }] }] },
  };
}

export const KEEP_WARM_DENY_HOOK = `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "OpenMausBot keep-warm ping: no tools" } }));\n`;

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

export function forkUsage(frame: Record<string, unknown>, earlier: readonly ClaudeCostSnapshot[]) {
  const usage = (frame.usage ?? {}) as Record<string, unknown>;
  const models = frame.modelUsage && typeof frame.modelUsage === "object" && !Array.isArray(frame.modelUsage)
    ? Object.keys(frame.modelUsage) : [];
  const tokens = {
    input: count(usage.input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
  };
  const state = claudeCostSnapshot(frame.total_cost_usd, frame.modelUsage);
  const costUsd = state ? turnCostFromRunningTotal(state.total, restoredCostBase(earlier, state, tokens)) : null;
  return { ...tokens, costUsd, model: models[0] ?? null };
}

export function parseKeepWarmResult(stdout: string, stderr: string, code: number | null, earlier: readonly ClaudeCostSnapshot[] = []): CacheWarmPingResult {
  let frame: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(stdout.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) frame = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: the CLI failed before answering (an unknown flag, a session it cannot resume).
  }
  if (!frame || frame.type !== "result") {
    const said = (stderr.trim() || stdout.trim()).split("\n").pop()?.slice(0, 300) ?? "";
    return { ok: false, reason: said ? `the ping failed: ${said}` : `the ping exited ${code ?? "without a code"}` };
  }
  const text = typeof frame.result === "string" ? frame.result : "";
  if (frame.is_error === true) {
    const limit = frame.api_error === "usage_limit_reached" || USAGE_LIMIT.test(text);
    return { ok: false, reason: limit ? "the account's usage limit refused the ping" : `the ping failed: ${text.slice(0, 300) || "API error"}`, ...(limit ? { limit: true } : {}) };
  }
  return { ok: true, ...forkUsage(frame, earlier) };
}

/** How a fork is started: in the conversation's engine home and, where turns are boxed, in a box like its turns'
 * (spawnCli boxes a spawn that names `box`; with the box off the spawn is unchanged). The box is asked for by name, never
 * by owner: a fork is not the bot's engine, so nothing tracks it as one. `dir` holds the fork's private files; the deny
 * hook in it is named only inside the settings file, so the folder is put in the box, read-only. */
export function forkSpawnOptions(contract: Pick<KeepWarmContract, "hookTokenDir">, dir: string): Omit<CliSpawnOptions, "env" | "cwd" | "stdio"> {
  return { engineHome: true, botWork: true, box: { ro: [dir, ...(contract.hookTokenDir ? [contract.hookTokenDir] : [])], engine: "claudeAgent" } };
}

/** Never throws. */
export function runKeepWarmPing(opts: {
  cli: string;
  contract: KeepWarmContract;
  sessionId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<CacheWarmPingResult> {
  const earlier = readCostHistory()[opts.sessionId] ?? [];
  return runForkedPrompt({ ...opts, what: "ping", prompt: KEEP_WARM_PROMPT, persist: false, timeoutMs: opts.timeoutMs ?? KEEP_WARM_TIMEOUT_MS,
    parse: (stdout, stderr, code) => parseKeepWarmResult(stdout, stderr, code, earlier), failed: (reason) => ({ ok: false, reason }) });
}

/** One prompt on a fork of a live session, with that session's exact launch contract so its cached prompt start is read
 * again; no tool can run in it, and the servers it starts run where a turn's do. Never throws. The credentialed settings
 * and MCP servers live in a 0700 temp dir removed at exit. */
export async function runForkedPrompt<T>(opts: {
  cli: string;
  contract: KeepWarmContract;
  sessionId: string;
  /** what the fork is, in the failure reasons: "the ping timed out" */
  what: string;
  prompt: string;
  persist: boolean;
  timeoutMs: number;
  parse: (stdout: string, stderr: string, code: number | null) => T;
  failed: (reason: string) => T;
  signal?: AbortSignal;
}): Promise<T> {
  const { contract, what } = opts;
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "omb-keepwarm-"));
  } catch (error) {
    return opts.failed(`the ${what} could not start: ${(error as Error).message}`);
  }
  try {
    const env: NodeJS.ProcessEnv = { ...contract.options.env };
    const denyPath = join(dir, "deny-tools.mjs");
    writeFileSync(denyPath, KEEP_WARM_DENY_HOOK, { mode: 0o600 });
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify(keepWarmSettings(contract.settings, `"${process.execPath}" "${denyPath}"`)), { mode: 0o600 });
    const mcpConfigPath = contract.mcpServers ? join(dir, "mcp.json") : null;
    if (mcpConfigPath) writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: contract.mcpServers }), { mode: 0o600 });
    const subagentPromptPath = writeSubagentMemory(dir, contract.subagentSystem);
    // The harness's hook helper must never hear about a fork.
    for (const key of Object.keys(env)) if (key.startsWith("OMB_HOOK_")) delete env[key];
    // In the packaged app process.execPath is Electron: the deny hook runs it as node.
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
    const sdk = await loadClaudeSdk();
    // The question tool stays listed, as the turn's prefix holds it; nobody answers it here.
    const ask = claudeAskServer(sdk, () => undefined, contract.toolScope);
    const ran = await runClaudeOnce({
      cli: opts.cli, executable: contract.executable, prompt: opts.prompt,
      options: {
        ...keepWarmOptions(contract, { sessionId: opts.sessionId, settingsPath, mcpConfigPath, subagentPromptPath }, opts.persist), env, cwd: contract.cwd,
        mcpServers: { [ASK_SERVER]: ask },
        canUseTool: async () => ({ behavior: "deny", message: "OpenMausBot keep-warm ping: no tools" }),
      },
      spawn: forkSpawnOptions(contract, dir), timeoutMs: opts.timeoutMs, signal: opts.signal, maxOutputBytes: 1_000_000,
      timedOut: `the ${what} timed out`, aborted: `the ${what} was interrupted`,
    });
    if (!ran.result && ran.error) {
      if (ran.error === `the ${what} timed out` || ran.error === `the ${what} was interrupted`) return opts.failed(ran.error);
      if (ran.error === "output exceeded the limit") return opts.failed(`the ${what}'s output exceeded 1 MB`);
    }
    return opts.parse(ran.result ? JSON.stringify(ran.result) : "", ran.stderr || ran.error || "", ran.code);
  } catch (error) {
    return opts.failed(`the ${what} could not start: ${(error as Error).message}`);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
