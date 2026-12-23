// mausbot.run on the server: which program a page's button runs, on whose computer, and in what order. The computer is
// always the viewing person's own lent one, never the page author's.
import type { SharedComputers } from "../shared-computers.ts";
import { callOutcome } from "../saved-steps/computer-client.ts";
import { APP_LIMITS } from "../../shared/app.ts";
import { runWorkflow } from "./run.ts";
import type { PageWorkflow } from "./workflow.ts";

export interface PageWorkflowDeps {
  /** The approved workflow of a skill that is on for the bot; null when it has none by that name. */
  workflow(botId: string, name: string): PageWorkflow | { error: string } | null;
  computers: Pick<SharedComputers, "status" | "request" | "holdScreen">;
  /** Why this bot may not use a lent screen now, asked again before every action; null when it may. */
  refusal(botId: string): string | null;
  /** The bot, for the lent computer's own menu. */
  by(botId: string): { name: string; color: string } | null;
  queueMs?: number;
  runMs?: number;
}

export interface PageRunCall { botId: string; name: string; args: Record<string, unknown>; engaged: boolean; person: string | null;
  /** Asked again before every action: whether the viewer may still run it. */
  allowed?(): boolean }
export type PageRunAnswer = { ok: true; result: unknown; checked: boolean } | { ok: false; status: number; message: string };

const QUEUE_MS = 60_000;
const QUEUE_MAX = 8;
const ERROR_MAX = 600;

export function createPageWorkflows(deps: PageWorkflowDeps) {
  const lines = new Map<string, { waiting: number; tail: Promise<void> }>();
  const refuse = (status: number, message: string): PageRunAnswer => ({ ok: false, status, message: message.slice(0, ERROR_MAX) });

  function computerFor(person: string, workflow: PageWorkflow): { id: string; name: string } | string {
    const lent = deps.computers.status(person).filter((one) => one.scopes.screen);
    if (workflow.computer) {
      const named = lent.filter((one) => one.name.toLowerCase() === workflow.computer!.toLowerCase());
      if (named.length > 1) return `More than one of your computers is called ${workflow.computer}.`;
      if (!named[0]) return `${workflow.computer} isn't sharing its apps and screen with MausBot. Open MausBot on it and turn that on.`;
      return named[0].online ? named[0] : `${workflow.computer} is offline. Open MausBot on it, and make sure it is awake.`;
    }
    const online = lent.filter((one) => one.online);
    if (!online.length) return "None of your computers is sharing its apps and screen with MausBot right now. Open MausBot on the one with the app.";
    return online.length === 1 ? online[0]! : "Several of your computers share their screen, and this workflow doesn't say which one to use.";
  }

  /** Runs wait their turn on a computer, in the order they were asked. Null: the line is full, or the wait ran out. */
  async function inLine(id: string): Promise<(() => void) | null> {
    const line = lines.get(id) ?? { waiting: 0, tail: Promise.resolve() };
    if (line.waiting >= QUEUE_MAX) return null;
    lines.set(id, line);
    line.waiting += 1;
    const before = line.tail;
    let finish!: () => void;
    const mine = new Promise<void>((resolve) => { finish = resolve; });
    line.tail = before.then(() => mine);
    const done = () => { finish(); line.waiting -= 1; if (!line.waiting) lines.delete(id); };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), deps.queueMs ?? QUEUE_MS); });
    const first = await Promise.race([before, late]);
    clearTimeout(timer);
    if (first !== "late") return done;
    done();
    return null;
  }

  return {
    async run(call: PageRunCall): Promise<PageRunAnswer> {
      const { person, botId } = call;
      if (!call.engaged) return refuse(403, "A workflow runs only right after you click in the page. Click again to run it.");
      if (!person) return refuse(403, "Sign in to MausBot as the person who shares the computer to run this: here, MausBot can't tell whose computer to use.");
      const off = deps.refusal(botId);
      if (off) return refuse(403, off);
      const workflow = deps.workflow(botId, call.name);
      if (!workflow) return refuse(404, `There is no workflow called ${call.name}, or it is switched off for this bot.`);
      if ("error" in workflow) return refuse(422, workflow.error);
      if (workflow.confirm) return refuse(409, `${call.name} has to ask you first (${workflow.confirm}), and a page can't ask yet. Ask the bot to do it in the chat.`);
      const computer = computerFor(person, workflow);
      if (typeof computer === "string") return refuse(409, computer);
      const leave = await inLine(computer.id);
      if (!leave) return refuse(503, `${computer.name} is still busy with earlier clicks, so this one did not run. Try again in a moment.`);
      const withdrawn = (): string | null => {
        const now = deps.workflow(botId, call.name);
        return deps.refusal(botId)
          ?? (call.allowed && !call.allowed() ? "You can no longer run this page's workflows." : null)
          ?? (!now || "error" in now || now.sha256 !== workflow.sha256 ? `${call.name} was changed or switched off, so it stopped.` : null);
      };
      const hold = deps.computers.holdScreen(person, computer.id);
      try {
        const outcome = await runWorkflow(workflow.source, call.args, {
          async call(tool, args, signal) {
            const stopped = withdrawn();
            if (stopped) return { ok: false, error: stopped };
            try {
              return callOutcome(await deps.computers.request({ computer_id: computer.id, action: "computer_call", tool_name: tool, arguments: args }, person, () => !signal.aborted && withdrawn() === null, deps.by(botId), hold));
            } catch (error) {
              return { ok: false, error: withdrawn() ?? (error instanceof Error ? error.message : "the computer could not be reached") };
            }
          },
        }, AbortSignal.timeout((deps.runMs ?? APP_LIMITS.pageRunMs) + 5_000), deps.runMs);
        if (outcome.ok) return { ok: true, result: outcome.result, checked: outcome.checked };
        return refuse(422, `${outcome.error.slice(0, ERROR_MAX - 120)}${outcome.acted ? ` It had already started, so look at ${computer.name} before trying again.` : ""}`);
      } finally {
        hold.release();
        leave();
      }
    },
  };
}
export type PageWorkflows = ReturnType<typeof createPageWorkflows>;
