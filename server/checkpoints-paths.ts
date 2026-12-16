import { spawn } from "node:child_process";
import { OWN_GROUP, stopGroup } from "./group-exec.ts";
import { checkpointGitSlots } from "./job-slots.ts";

export const GIT_TIMEOUT_MS = 120_000;
export class GitTimeoutError extends Error {}
export class UntrackedScanError extends Error {}

export function runGitStream(args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  return checkpointGitSlots.run(() => new Promise<string>((resolvePromise, rejectPromise) => {
    signal?.throwIfAborted();
    const child = spawn("git", args, { cwd, env, ...OWN_GROUP, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "", ended = false;
    const finish = (error?: unknown, out?: string) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error !== undefined) rejectPromise(error);
      else resolvePromise(out ?? "");
    };
    const fail = (error: unknown) => { if (ended) return; stopGroup(child); finish(error); };
    const abort = () => fail(signal!.reason);
    const timer = setTimeout(() => fail(new GitTimeoutError(`git ${args[0]} timed out after ${GIT_TIMEOUT_MS / 1000} s`)), GIT_TIMEOUT_MS);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, 400); });
    child.stdout.once("error", fail);
    child.stderr.once("error", fail);
    child.once("error", fail);
    child.once("close", (code, exitSignal) => {
      if (ended) return;
      if (code !== 0 || exitSignal) return fail(new Error(`git ${args[0]}: ${(stderr || String(exitSignal || code)).trim().slice(0, 400)}`));
      finish(undefined, Buffer.concat(chunks).toString("utf8"));
    });
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  }), { signal });
}

export function runGitPaths(args: string[], cwd: string, env: NodeJS.ProcessEnv, visit: (path: Buffer) => Promise<void>, signal?: AbortSignal, initial: readonly Buffer[] = []): Promise<void> {
  return checkpointGitSlots.run(() => new Promise<void>((resolvePromise, rejectPromise) => {
    signal?.throwIfAborted();
    const child = spawn("git", args, { cwd, env, ...OWN_GROUP, stdio: ["ignore", "pipe", "pipe"] });
    let pending: Buffer = Buffer.alloc(0), stderr = "", ended = false;
    let processing = Promise.resolve();
    child.stdout.pause();
    const finish = (error?: unknown) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error !== undefined) rejectPromise(error);
      else resolvePromise();
    };
    const fail = (error: unknown) => { if (ended) return; stopGroup(child); finish(error); };
    const abort = () => fail(signal!.reason);
    const timer = setTimeout(() => fail(new GitTimeoutError(`git ${args[0]} path scan timed out after ${GIT_TIMEOUT_MS / 1000} s`)), GIT_TIMEOUT_MS);
    timer.unref();
    processing = processing.then(async () => {
      for (let offset = 0; offset < initial.length && !ended; offset += 4) await Promise.all(initial.slice(offset, offset + 4).map(visit));
      if (!ended) child.stdout.resume();
    });
    void processing.catch(fail);
    child.stdout.on("data", (chunk: Buffer) => {
      child.stdout.pause();
      processing = processing.then(async () => {
        if (ended) return;
        const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let start = 0;
        let batch: Promise<void>[] = [];
        for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
          if (ended) return;
          if (end > start) batch.push(visit(bytes.subarray(start, end)));
          start = end + 1;
          if (batch.length === 4) { await Promise.all(batch); batch = []; }
        }
        await Promise.all(batch);
        pending = Buffer.from(bytes.subarray(start));
        if (!ended) child.stdout.resume();
      });
      void processing.catch(fail);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, 400); });
    child.stdout.once("error", fail);
    child.stderr.once("error", fail);
    child.once("error", fail);
    child.once("close", (code, exitSignal) => {
      void processing.then(() => {
        if (ended) return;
        if (code !== 0 || exitSignal) return fail(new Error(`git path listing failed: ${stderr || exitSignal || code}`));
        if (pending.length) return fail(new Error("git path listing ended without a NUL separator"));
        finish();
      }, fail);
    });
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  }), { signal });
}
