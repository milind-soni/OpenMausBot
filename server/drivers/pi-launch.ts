// What a pi turn's process is launched with, and the contract a kept process serves a later turn under. The model, the
// thinking level, the session to resume and OpenMausBot's standing prompt go on the command line, so pi starts ready and
// a turn sends nothing before its prompt but one get_state.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findCliCandidates } from "../env-path.ts";
import { spawnCli } from "../procs.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import type { SendTurnInput } from "../contracts.ts";
import type { ToolScope } from "../../shared/tool-scope.ts";
import { keyedStable } from "./prompt-split.ts";
import { piAgentDir } from "./pi-agent-dir.ts";
import { buildMcpServers, piToolMenu } from "./pi-mcp-servers.ts"; import { mcpAuthRo } from "../mcp-gate-config.ts";
import { ensurePiInjectModel, PI_DRIVER_KIND, piEnvironment, piThinkingLevel } from "./pi-models.ts";
import { PiProcess } from "./pi-process.ts";
import { piSessionDir, piSessionPath, piTurnArgs } from "./pi-session.ts";

const digest = (value: unknown): string => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value) ?? "").digest("hex");

/** Which copy of the CLI a launch runs: an update in place replaces the file. */
function cliIdentity(cli: string, path: string | undefined): string {
  const at = findCliCandidates(cli, path ?? "")[0] ?? cli;
  try {
    const { mtimeMs, size } = statSync(at);
    return `${at}:${mtimeMs}:${size}`;
  } catch {
    return at;
  }
}

/** The agent folder's files pi reads once at start (it reads auth.json again on every request). */
function agentFiles(env: Record<string, string | undefined>): Record<string, string | null> {
  const dir = piAgentDir(env);
  return Object.fromEntries(["settings.json", "models.json", "mcp.json"].map((name) => {
    try {
      return [name, digest(readFileSync(join(dir, name), "utf8"))];
    } catch {
      return [name, null];
    }
  }));
}

export interface PiLaunch {
  sessionDir: string;
  /** The session the turn resumes, when it can be resumed here; null starts a new one. */
  sessionPath: string | null;
  chosen: { provider: string; modelId: string } | null;
  /** OpenMausBot's standing prompt, which pi's system prompt holds; null when the turn has no split prompt. */
  stable: string | null;
  roster: string;
  contract: string;
  /** Writes the private files and starts pi; the caller owns the process from here. */
  spawn(): PiProcess;
}

export interface PiLaunchInput {
  cli: string;
  instanceId: string;
  /** process.env, the instance's environment and its own agent folder. */
  env: Record<string, string | undefined>;
  turn: SendTurnInput;
  toolScope: ToolScope | undefined;
  askUser: boolean;
  contextWindow: number | undefined;
}

/** Security: the MCP config carries credentials, so it is a 0600 file named by OMB_MCP_CONFIG, never argv; values in the
 * contract are hashed. A kept process serves a later turn only when everything here is unchanged but the session, which
 * the caller matches itself. */
export function planPiLaunch({ cli, instanceId, env, turn, toolScope, askUser, contextWindow }: PiLaunchInput): PiLaunch {
  // Before any credential-bearing temp file, so a model setup failure leaves nothing to clean up.
  const chosen = typeof turn.model === "string" && turn.model ? ensurePiInjectModel(turn.model, env) : null;
  const authMounts = new Set<string>(), mcpServers = buildMcpServers(turn, authMounts);
  const sessionDir = piSessionDir(turn, instanceId);
  const sessionPath = piSessionPath(turn, sessionDir);
  const baseArgs = [...piTurnArgs(sessionDir),
    ...(chosen ? ["--provider", chosen.provider, "--model", chosen.modelId] : []),
    ...(turn.effort ? ["--thinking", piThinkingLevel(turn.effort)] : []),
    "-e", SPAWNED_PROXIES.piMcpExtension];
  const menu = piToolMenu(turn, contextWindow);
  const mcpConfig = { mcpServers: mcpServers ?? {}, toolScope, approvalMode: turn.approvalMode, askUser, menu };
  const stable = typeof turn.systemStable === "string" && typeof turn.systemVolatile === "string" ? turn.systemStable : null;
  const childEnv = piEnvironment(env);
  // The bot's server ranking moves as it uses its servers: a kept process keeps the menu it started with.
  const { rank: _rank, ...menuShape } = menu;
  const contract = JSON.stringify({
    cli: cliIdentity(cli, childEnv.PATH),
    args: digest(baseArgs),
    cwd: turn.cwd ?? null,
    mcp: digest({ ...mcpConfig, menu: menuShape }),
    // Without the team roster, which a kept process gets as a note when it changes.
    stable: stable === null ? null : digest(keyedStable(turn) ?? ""),
    agent: agentFiles(env),
    env: digest(Object.entries(childEnv).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  });
  return {
    sessionDir, sessionPath, chosen, stable, roster: turn.systemRoster ?? "", contract,
    spawn() {
      const privateDir = mkdtempSync(join(tmpdir(), "omb-pi-mcp-"));
      const scopeReadyPath = toolScope !== undefined ? join(privateDir, "scope-ready.json") : undefined;
      try {
        writeFileSync(join(privateDir, "mcp.json"), JSON.stringify({ ...mcpConfig, scopeReadyPath }), { mode: 0o600 });
        // pi renders this file's text as its system prompt's <addendum>: after pi's own fixed text and before the
        // conversation's folder (<cwd>), so a bot's conversations share the provider's cached prefix through it.
        const systemPath = stable ? join(privateDir, "system.md") : null;
        if (systemPath) writeFileSync(systemPath, stable!, { mode: 0o600 });
        const args = [...baseArgs.slice(0, 4), ...(sessionPath ? ["--session", sessionPath] : []), ...baseArgs.slice(4),
          ...(systemPath ? ["--append-system-prompt", systemPath] : [])];
        const child = spawnCli(cli, args, {
          stdio: ["pipe", "pipe", "pipe"],
          cwd: turn.cwd,
          box: { rw: [sessionDir, privateDir], engine: PI_DRIVER_KIND, ro: mcpAuthRo(authMounts) },
          env: { ...childEnv, OMB_MCP_CONFIG: join(privateDir, "mcp.json") },
        }, "bot");
        const proc = new PiProcess(child, turn.threadId, contract, privateDir);
        proc.resumed = sessionPath !== null;
        proc.roster = turn.systemRoster ?? "";
        return proc;
      } catch (error) {
        // spawnCli can throw synchronously; a partial file could still hold credentials.
        try {
          rmSync(privateDir, { recursive: true, force: true });
        } catch {}
        throw error;
      }
    },
  };
}

/** Where the extension confirms the turn's tool selection is enforced. */
export const piScopeReadyPath = (proc: PiProcess): string => join(proc.privateDir, "scope-ready.json");
