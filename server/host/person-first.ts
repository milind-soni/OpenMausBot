// The person's own message in their one-to-one chat goes first. Sent while the bot works, it is steered into the running
// turn or waits in the queue, and the engine reads a steered message only once the tool call it is in returns: a command
// that polls CI can keep it unread for ten minutes. So once a tool call has run PERSON_FIRST_MS while the person's message
// waits unanswered, the turn is stopped and the message runs next, ahead of anything else queued in that chat. Only a
// person's own message does this: rooms, routines, teammates and apps wait their turn. Where several people write (a Team
// Cloud's shared chat), only the person whose request runs does it; anyone else's line waits in the queue
// and never reaches this. A turn waiting on the person (a question, a sign-in) or on a computer is
// never stopped this way.
import type { RuntimeEvent } from "../contracts.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";

export const PERSON_FIRST_MS = 60_000;
/** How soon a turn that was waiting on the person or a computer when its time came is looked at again. */
const RECHECK_MS = 10_000;

/** A message from the person that waits on the running turn. */
export interface PersonWait {
  /** Still the same run and still allowed to interrupt it. */
  current?(): boolean;
  /** Steered into the turn, so stopping the turn would drop it: this queues it again, ahead of the queue, with `note`
   * (what was stopped, for the model; on every read one and the newest unread one) after the person's words.
   * Absent when it already waits in the queue. */
  requeue?(note?: string): void;
  /** Already waiting in the queue: adds `note` after the person's words, for the turn that runs them. */
  note?(note: string): void;
  /** It runs in a turn of its own (a command), so that turn is told even when a steered message is queued again too. */
  alone?: boolean;
  /** A tool call returned since it was steered, so the engine may have read it. */
  read?: boolean;
}

export interface PersonFirstDeps {
  waiting(threadId: string): boolean;
  /** Stops the thread's running turn; `line` is the plain sentence the person sees for it. */
  stop(threadId: string, line: string): Promise<unknown>;
  firstMs?: number;
  now?(): number;
  /** Runs `run` after `ms`; the returned function cancels it. */
  schedule?(run: () => void, ms: number): () => void;
}

interface RunningTool {
  at: number;
  /** The tool and, for a shell call, its command, as the engine described it. */
  label: string;
}

interface Watch {
  tools: Map<string, RunningTool>;
  waits: PersonWait[];
  cancel: (() => void) | null;
  acted: boolean;
}

/** "45 s", "9 min". */
export function ranFor(ms: number): string {
  return ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;
}

export function stoppedLine(ms: number, language?: string): string {
  return ms < 90_000
    ? serverLine(language, "server.personFirst.stoppedSeconds", { seconds: Math.max(1, Math.round(ms / 1000)) })
    : serverLine(language, "server.personFirst.stoppedMinutes", { minutes: Math.round(ms / 60_000) });
}

/** What the model is told after the person's words, in the turn that answers them. */
export function stoppedNote(label: string, ms: number): string {
  return `[OpenMausBot: your step ${JSON.stringify(label)} had run for ${ranFor(ms)} with this message unread, so it was stopped for you to answer first. Answer this now. If that step still matters, do not wait inside a command again: check it once, then use check_back or wait_until.]`;
}

/** The same for a message the engine may have read between two calls: the stopped turn can no longer answer it. */
export function readNote(label: string, ms: number): string {
  return `[OpenMausBot: your step ${JSON.stringify(label)} had run for ${ranFor(ms)} with this message unanswered, so it was stopped for you to answer first. You may have read this message already: do not repeat anything you already did for it. Answer this now. If that step still matters, do not wait inside a command again: check it once, then use check_back or wait_until.]`;
}

function toolLabel(event: Extract<RuntimeEvent, { type: "item.started" }>): string {
  const title = (event.title ?? "tool").trim() || "tool";
  const summary = (event.summary ?? event.displaySummary)?.replace(/\s+/g, " ").trim();
  return summary ? `${title}: ${summary}` : title;
}

export function createPersonFirst(deps: PersonFirstDeps) {
  const firstMs = Math.max(500, deps.firstMs ?? PERSON_FIRST_MS);
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? ((run: () => void, ms: number) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  });
  const watches = new Map<string, Watch>();

  const watchOf = (threadId: string): Watch => {
    let watch = watches.get(threadId);
    if (!watch) watches.set(threadId, (watch = { tools: new Map(), waits: [], cancel: null, acted: false }));
    return watch;
  };

  const disarm = (watch: Watch) => {
    watch.cancel?.();
    watch.cancel = null;
  };

  const forget = (threadId: string) => {
    const watch = watches.get(threadId);
    if (watch) disarm(watch);
    watches.delete(threadId);
  };

  const current = (wait: PersonWait) => wait.current?.() ?? true;

  const act = (threadId: string, watch: Watch, tool: RunningTool) => {
    watch.acted = true;
    const ran = now() - tool.at;
    void Promise.resolve().then(() => {
      if (watches.get(threadId) !== watch) return;
      if (![...watch.tools.values()].includes(tool) || deps.waiting(threadId)) {
        watch.acted = false;
        check(threadId);
        return;
      }
      const waits = watch.waits.splice(0).filter(current);
      if (!waits.length) { watch.acted = false; return; }
      const noted = waits.findLast((wait) => wait.requeue && !wait.read);
      const told = waits.find((wait) => wait.note && (wait.alone || !waits.some((other) => other.requeue)));
      for (const wait of waits) {
        if (watches.get(threadId) !== watch || !current(wait)) continue;
        if (wait === told) wait.note?.(stoppedNote(tool.label, ran));
        wait.requeue?.(wait.read ? readNote(tool.label, ran) : wait === noted ? stoppedNote(tool.label, ran) : undefined);
      }
      if (watches.get(threadId) === watch && waits.some(current)) return deps.stop(threadId, stoppedLine(ran, conversationLanguage(threadId)));
    }).catch(() => {});
  };

  /** Acts once the oldest running tool call has held a waiting message for `firstMs`, else looks again then. */
  const check = (threadId: string) => {
    const watch = watches.get(threadId);
    if (!watch) return;
    disarm(watch);
    if (watch.acted || watch.waits.length === 0) return;
    let oldest: RunningTool | null = null;
    for (const tool of watch.tools.values()) if (!oldest || tool.at < oldest.at) oldest = tool;
    if (!oldest) return;
    const due = oldest.at + firstMs - now();
    if (due > 0) {
      watch.cancel = schedule(() => check(threadId), due);
      return;
    }
    if (deps.waiting(threadId)) {
      watch.cancel = schedule(() => check(threadId), RECHECK_MS);
      return;
    }
    act(threadId, watch, oldest);
  };

  const answered = (threadId: string) => {
    const watch = watches.get(threadId);
    if (!watch?.waits.some((wait) => wait.read)) return;
    watch.waits = watch.waits.filter((wait) => !wait.read);
    check(threadId);
  };

  return {
    /** The person's own message is waiting on this thread's running turn. */
    wait(threadId: string, wait: PersonWait): void {
      if (!current(wait)) return;
      const watch = watchOf(threadId);
      watch.waits.push(wait);
      check(threadId);
    },

    /** Before a stop after which the queue runs: every steered message the engine has not read is queued again. */
    requeueUnread(threadId: string): void {
      const watch = watches.get(threadId);
      if (!watch) return;
      const unread = watch.waits.filter((wait) => wait.requeue && !wait.read && current(wait));
      watch.waits = watch.waits.filter((wait) => !unread.includes(wait));
      for (const wait of unread) wait.requeue?.();
    },

    onEvent(event: RuntimeEvent): void {
      const { threadId } = event;
      switch (event.type) {
        case "turn.started":
        case "turn.completed":
          forget(threadId);
          return;
        case "item.started":
          if (event.itemType !== "tool" || !event.itemId) return;
          watchOf(threadId).tools.set(event.itemId, { at: now(), label: toolLabel(event) });
          check(threadId);
          return;
        case "item.completed": {
          if (event.itemType === "assistant_text") {
            if (!event.synthetic) answered(threadId);
            return;
          }
          const watch = watches.get(threadId);
          if (event.itemType !== "tool" || !watch) return;
          if (event.itemId) watch.tools.delete(event.itemId);
          // The engine's next step reads a steered message with this result. Stopping a long call after this one still
          // ends the turn that would answer it, so it is queued again, with a note not to repeat what was done for it.
          watch.waits = watch.waits.map((wait) => ({ ...wait, read: true }));
          check(threadId);
          return;
        }
        case "content.delta":
          if (event.streamKind === "assistant_text" && !event.synthetic && event.delta.trim()) answered(threadId);
          return;
      }
    },

    forget,
  };
}
