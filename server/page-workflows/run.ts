// Runs one page workflow: its program in psychoscript's confined VM, where `computer.*` is all it can reach. Every action
// is its own job to the lent computer, so that desktop's grant, screen lock and per-argument checks hold for each one.
import { setTimeout as delay } from "node:timers/promises";
import { Host, Runtime, type Json } from "psychoscript";

import { APP_LIMITS } from "../../shared/app.ts";
import type { ComputerCaller } from "../saved-steps/resolve.ts";
import { describeTarget, FIND_MS, lentScreen, ScreenError, type Target } from "./screen.ts";

export type WorkflowOutcome =
  | { ok: true; result: Json; checked: boolean }
  /** `acted`: something on the screen may have changed before it stopped. */
  | { ok: false; error: string; acted: boolean };

const OUTPUT_MAX_BYTES = 256 * 1024;
const WAIT_MAX_MS = 60_000;
const TEXT_FIELDS = ["app", "window", "role", "name", "text", "value"] as const;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const point = (value: unknown): [number, number] | null => (Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "number" && Number.isFinite(part)) ? [value[0], value[1]] : null);

function targetOf(input: Record<string, unknown>, step: string): Target {
  const target: Record<string, unknown> = {};
  for (const field of TEXT_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== "string" && typeof value !== "number") throw new ScreenError(`${step} needs ${field} to be text.`);
    target[field] = String(value);
  }
  if (!target.app) throw new ScreenError(`${step} needs the app's name.`);
  if (input.nth !== undefined) {
    if (!Number.isSafeInteger(input.nth) || (input.nth as number) < 0) throw new ScreenError(`${step} needs nth to be 0 or more.`);
    target.nth = input.nth;
  }
  return target as unknown as Target;
}

const names = (target: Target) => target.role !== undefined || target.name !== undefined || target.text !== undefined || target.value !== undefined;
const waitOf = (input: Record<string, unknown>) => (typeof input.timeoutMs === "number" ? Math.min(WAIT_MAX_MS, Math.max(0, input.timeoutMs)) : FIND_MS);

/** The VM's own wrapping taken off a failure, its line kept for whoever fixes the program. */
const plain = (message: string) => message.replace(/^(?:Error|StepFailed): /, "").replace(/^computer\.\w+: /, "").replace(/\.?\s+at <program>:(\d+):\d+[\s\S]*$/, " (line $1).");

export async function runWorkflow(source: string, args: Record<string, unknown>, caller: ComputerCaller, signal: AbortSignal, runMs: number = APP_LIMITS.pageRunMs): Promise<WorkflowOutcome> {
  const screen = lentScreen(caller);
  let acted = false;
  let checked = false;
  let stoppedBy: string | null = null;

  /** One call at a time, whatever the program starts together: they share one screen. */
  let turn: Promise<unknown> = Promise.resolve();
  const step = (name: string, work: (input: Record<string, unknown>, within: AbortSignal) => Promise<unknown>) =>
    Host.fn(async ([given], call) => {
      const within = AbortSignal.any([signal, call.signal]);
      const mine = turn.then(() => work(typeof given === "string" ? { app: given } : record(given), within));
      turn = mine.catch(() => {});
      try {
        return (await mine ?? null) as Json;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        if (!signal.aborted) stoppedBy = why;
        throw Host.fail("StepFailed", `computer.${name}: ${why}`);
      }
    }, { type: "async" });

  const act = (name: string, tool: string, make: (input: Record<string, unknown>) => { args: Record<string, unknown>; on?: Target }) =>
    step(name, async (input, within) => {
      const { args: sent, on } = make(input);
      const target = on ?? targetOf(input, name);
      checked = false;
      // Set once the action itself is sent: a target that was never found changed nothing.
      await screen.act(tool, sent, target, within, () => { acted = true; });
    });

  const runtime = Runtime.make({
    limits: { timeoutMs: runMs, maxOutputBytes: OUTPUT_MAX_BYTES },
    globals: () => ({
      computer: {
        open: step("open", async (input, within) => { const { app } = targetOf(input, "open"); checked = false; await screen.open(app, within, () => { acted = true; }); }),
        click: act("click", "click", (input) => {
          const at = point(input.at);
          const target = targetOf(input, "click");
          if (!at && !names(target)) throw new ScreenError("click needs a role and name, or at: [x, y].");
          return { args: at ? { x: at[0], y: at[1] } : {}, on: at ? { app: target.app, ...(target.window ? { window: target.window } : {}) } : target };
        }),
        type: act("type", "type_text", (input) => {
          const { text: _text, ...on } = targetOf(input, "type");
          if (input.text === undefined) throw new ScreenError("type needs text.");
          return { args: { text: String(input.text) }, on };
        }),
        set: act("set", "set_value", (input) => {
          const { value: _value, ...on } = targetOf(input, "set");
          if (input.value === undefined || !names(on)) throw new ScreenError("set needs a role and name, and a value.");
          return { args: { value: String(input.value) }, on };
        }),
        press: step("press", async (input, within) => {
          const keys = Array.isArray(input.keys) ? input.keys.map(String) : String(input.keys ?? input.key ?? "").split("+").map((key) => key.trim()).filter(Boolean);
          if (!keys.length) throw new ScreenError("press needs keys, as \"return\" or \"cmd+s\".");
          const target = targetOf(input, "press");
          checked = false;
          await screen.act(keys.length > 1 ? "hotkey" : "press_key", keys.length > 1 ? { keys } : { key: keys[0] }, target, within, () => { acted = true; });
        }),
        drag: act("drag", "drag", (input) => {
          const from = point(input.from), to = point(input.to);
          const target = targetOf(input, "drag");
          if (!from || !to) throw new ScreenError("drag needs from: [x, y] and to: [x, y].");
          return { args: { from_x: from[0], from_y: from[1], to_x: to[0], to_y: to[1], delivery_mode: "foreground" }, on: { app: target.app, ...(target.window ? { window: target.window } : {}) } };
        }),
        read: step("read", async (input, within) => (await screen.read(targetOf(input, "read"), within)).map(({ role, name, value }) => ({ role, name, value }))),
        waitFor: step("waitFor", async (input, within) => { await screen.until(targetOf(input, "waitFor"), input.gone === true, waitOf(input), within); }),
        check: step("check", async (input, within) => {
          const target = targetOf(input, "check");
          if (!names(target)) throw new ScreenError("check needs something to look for: a role, name, text or value.");
          await screen.until(target, input.gone === true, waitOf(input), within).catch((error: unknown) => {
            throw error instanceof ScreenError ? new ScreenError(`expected ${input.gone === true ? "no " : ""}${describeTarget(target)}. ${error.message}`) : error;
          });
          checked = true;
        }),
        sleep: Host.fn(async ([ms], call) => { await delay(Math.min(10_000, Math.max(0, Number(ms) || 0)), undefined, { signal: AbortSignal.any([signal, call.signal]) }); return null; }, { type: "async" }),
      },
    }),
  });

  const compiled = runtime.compile(source);
  if (!compiled.ok) return { ok: false, error: `The workflow's program has a mistake: ${compiled.error.message}`, acted: false };
  const outcome = await runtime.program(compiled.value, { bindings: { args: args as Json } }).run({ signal }).catch((error: unknown) => ({ thrown: error }));
  if ("thrown" in outcome) return { ok: false, error: signal.aborted ? "The workflow was stopped." : stoppedBy ?? "The workflow could not run.", acted };
  if (outcome.ok === true) return { ok: true, result: (outcome.value ?? null) as Json, checked };
  if (outcome.ok === "suspended") return { ok: false, error: "The workflow stopped before it finished.", acted };
  const { kind, message } = outcome.error;
  return { ok: false, error: kind === "TimeoutExceeded" ? `The workflow ran past ${Math.round(runMs / 1000)} seconds.` : plain(message), acted };
}
