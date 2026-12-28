// A Codex launch that throws before its process runs a turn: the kernel refuses the command line, the bot box refuses the
// spawn, a file it needs cannot be opened. The turn ends with that reason; dropped, it would look like work for good.
import type { ChildProcess } from "node:child_process";
import { describeSpawnFailure, type SpawnFailure } from "../procs.ts";
import { shortageCode } from "../process-shortage.ts";
import { redactSecretsInText } from "../redact.ts";

/** What the person is told. Only a failed spawn is about the CLI: a missing file of the box's own is not "not installed". */
export function codexLaunchFailure(thrown: unknown, cli: string, cwd: string): SpawnFailure {
  const error = (thrown instanceof Error ? thrown : new Error(String(thrown))) as NodeJS.ErrnoException;
  if (error.syscall?.startsWith("spawn") || shortageCode(error)) return describeSpawnFailure(error, cli, cwd);
  // Node's own words quote the start of the value, which may be a tool's key.
  if (error.code === "ERR_INVALID_ARG_VALUE") return { message: "Codex could not start: one of its arguments or variables has a value no program can be given, such as one with a NUL byte.", setup: false };
  return { message: `Codex could not start: ${redactSecretsInText(error.message)}`, setup: false };
}

/** Out of file descriptors, Node gives a child without its pipes and says why a moment later. */
export function assertPipes<T extends ChildProcess>(child: T): T | Promise<never> {
  return child.stdin && child.stdout && child.stderr ? child : new Promise((_, reject) => { child.once("error", reject); });
}

/** One turn's start, said once, and its end when a launch of it throws. `active` holds the turns now running by conversation. */
export function codexTurnStart(turn: {
  threadId: string;
  turnId: string;
  active: Map<string, { turnId: string }>;
  emit(event: { type: "turn.started" } | ({ type: "runtime.error" } & SpawnFailure) | { type: "turn.completed"; ok: false; stopReason: string; cost: null }): void;
  stopped(): boolean;
  failure(error: unknown): SpawnFailure;
  release(): void;
}): { announce(): void; launchFailed(error: unknown): void } {
  let announced = false;
  const announce = () => {
    if (announced) return;
    announced = true;
    turn.emit({ type: "turn.started" });
  };
  return {
    announce,
    launchFailed(error) {
      turn.release();
      const running = turn.active.get(turn.threadId)?.turnId === turn.turnId;
      // An announced turn that is no longer running has already ended.
      if (announced && !running) return;
      announce();
      if (running) turn.active.delete(turn.threadId);
      if (!turn.stopped()) turn.emit({ type: "runtime.error", ...turn.failure(error) });
      turn.emit({ type: "turn.completed", ok: false, stopReason: turn.stopped() ? "interrupted" : "spawn_error", cost: null });
    },
  };
}
