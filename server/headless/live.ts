import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { progressSize, type LiveStep, type TurnProgressActivity } from "../../shared/turn-progress.ts";

/** The app's own English for each step, by its key there. */
export const STEP_WORDS = {
  thinking: "Thinking",
  summarizing: "Summarizing earlier messages…",
  connecting: "Connecting tools…",
  working: "Working",
  reply: "Writing a reply",
  runCommand: "Running a command",
  runningNamed: "Running {target}",
  readFile: "Reading a file",
  readingNamed: "Reading {file}",
  writeFile: "Writing a file",
  writingNamed: "Writing {file}",
  editFile: "Editing a file",
  editingNamed: "Editing {file}",
  searchWeb: "Searching the web",
  searchingWebFor: "Searching the web for “{target}”",
  readPage: "Reading a page",
  readingSite: "Reading {target}",
  searching: "Searching",
  screen: "Looking at the screen",
  computer: "Using the screen",
  openPage: "Opening a page",
  whosAround: "Checking who's around",
  rooms: "Checking the groups",
  postRoom: "Posting in a group",
  messagePerson: "Passing on a message",
  publishPage: "Publishing a page",
  handoff: "Handing off a task",
  askTeammate: "Asking a teammate",
  sizeKb: "{count} KB",
  sizeMb: "{count} MB",
  stepsOne: "1 step",
  stepsMany: "{count} steps",
} as const;

type StepWord = keyof typeof STEP_WORDS;

const said = (key: StepWord, value?: string | number): string => STEP_WORDS[key].replace(/\{\w+\}/, () => String(value ?? ""));

export interface Step {
  activity: TurnProgressActivity | "thinking" | "reply" | "summarizing" | "connecting";
  /** What a command, a search, a page or a file step works on. */
  target?: string | undefined;
  tool?: string | undefined;
  bytes?: number | undefined;
  itemId?: string | undefined;
  /** The last lines a running command printed. */
  tail?: readonly string[] | undefined;
}

const PLAIN: Record<Exclude<Step["activity"], "tool">, StepWord> = {
  thinking: "thinking", reply: "reply", summarizing: "summarizing", connecting: "connecting", search: "searching",
  command: "runCommand", web: "searchWeb", fetch: "readPage", read: "readFile", write: "writeFile", edit: "editFile",
};
const NAMED: Partial<Record<Step["activity"], StepWord>> = {
  command: "runningNamed", web: "searchingWebFor", fetch: "readingSite", read: "readingNamed", write: "writingNamed", edit: "editingNamed",
};
const BY_TOOL: ReadonlyArray<[RegExp, StepWord]> = [
  [/\b(?:bash|shell|terminal|exec|command|run_command)\b/i, "runCommand"],
  [/\b(?:read|read_file|view|open_file)\b/i, "readFile"],
  [/\b(?:write|write_file|create_file)\b/i, "writeFile"],
  [/\b(?:edit|apply_patch|replace|str_replace)\b/i, "editFile"],
  [/\b(?:web_search|search_web)\b/i, "searchWeb"],
  [/\b(?:web_fetch|fetch_url|read_page)\b/i, "readPage"],
  [/\b(?:grep|glob|find|search)\b/i, "searching"],
  [/\b(?:screenshot|screen_capture)\b/i, "screen"],
  [/\b(?:click|type|keypress|press|scroll|computer)\b/i, "computer"],
  [/\b(?:open_url|navigate)\b/i, "openPage"],
  [/\b(?:list_bots|list_agents)\b/i, "whosAround"],
  [/\blist_rooms\b/i, "rooms"],
  [/\bpost_to_room\b/i, "postRoom"],
  [/\bmessage_person\b/i, "messagePerson"],
  [/\bpublish_page\b/i, "publishPage"],
  [/\bdelegate_bot\b/i, "handoff"],
  [/\b(?:ask_bot|send_message)\b/i, "askTeammate"],
];

function byTool(name: string): string {
  const bare = name.replace(/^mcp__[^_]+__/, "").split(":", 1)[0]!;
  return said(BY_TOOL.find(([pattern]) => pattern.test(bare))?.[1] ?? "working");
}

export function stepWords(step: Step): string {
  if (step.activity === "tool") return step.tool ? byTool(step.tool) : said("working");
  const named = step.target ? NAMED[step.activity] : undefined;
  const words = named ? said(named, step.target) : said(PLAIN[step.activity]);
  const size = progressSize(step.bytes);
  return size ? `${words} · ${said(size.unit === "kb" ? "sizeKb" : "sizeMb", size.count)}` : words;
}

/** A tool call as the transcript keeps it. */
export function toolWords(tool: { name: string; spoken?: string; label?: string; displaySummary?: string; step?: LiveStep }): string {
  if (tool.label?.trim()) return tool.label.trim();
  if (tool.step) return stepWords({ activity: tool.step.activity, target: tool.step.target, tool: tool.name });
  if (tool.displaySummary?.trim()) return tool.displaySummary.trim();
  const spoken = tool.spoken?.trim().replace(/[.\s]+$/, "");
  return spoken ? `${spoken[0]!.toUpperCase()}${spoken.slice(1)}` : byTool(tool.name);
}

export const stepCount = (count: number): string => (count === 1 ? said("stepsOne") : said("stepsMany", count));

/** Words still arriving: gone from here once the conversation has the message saved from them. */
export interface LiveReply {
  itemId: string | undefined;
  turnId: string | undefined;
  /** In a room, whose words they are. */
  botId?: string | undefined;
  text: string;
  done: boolean;
}

export interface LiveTurn {
  turnId: string | undefined;
  step: Step;
  /** Tool calls the turn has started. */
  steps: number;
  replies: readonly LiveReply[];
}

interface Turn extends LiveTurn {
  calls: ReadonlySet<string>;
  /** Words were missed: what follows of the same reply would start in its middle. */
  skipping: boolean;
}

const THINKING: Step = { activity: "thinking" };
const beginning = (turnId?: string): Turn => ({ turnId, step: THINKING, steps: 0, replies: [], calls: new Set(), skipping: false });
const MAX_REPLIES = 32;

/** What each conversation's turn is doing right now, from the server's live frames. */
export class LiveTurns {
  private readonly turns = new Map<string, Turn>();

  of(threadId: string): LiveTurn | undefined {
    return this.turns.get(threadId);
  }

  note(event: RuntimeEvent): void {
    const { threadId } = event;
    const turn = this.turns.get(threadId) ?? beginning(event.turnId);
    const next = (change: Partial<Turn>) => { this.turns.set(threadId, { ...turn, ...change }); };
    switch (event.type) {
      case "turn.started":
        this.turns.set(threadId, { ...beginning(event.turnId), ...(event.engineStart === "cold" ? { step: { activity: "connecting" } } : {}) });
        return;
      case "session.started":
        if (turn.step.activity === "connecting") next({ step: THINKING });
        return;
      case "turn.completed":
      case "cap.exhausted":
      case "session.exited":
        this.turns.delete(threadId);
        return;
      case "runtime.error":
        if (event.terminal) this.turns.delete(threadId);
        return;
      case "turn.progress":
        next({ step: { activity: event.activity, target: event.target ?? event.file, tool: event.tool, bytes: event.bytes, itemId: event.itemId, tail: event.tail } });
        return;
      case "item.started": {
        if (event.itemType !== "tool") return;
        const calls = event.itemId ? new Set([...turn.calls, event.itemId]) : turn.calls;
        const known = event.itemId !== undefined && turn.step.itemId === event.itemId;
        next({ calls, steps: Math.max(turn.steps, calls.size), skipping: false,
          ...(known ? {} : { step: { activity: event.step?.activity ?? "tool", target: event.step?.target, tool: event.title, itemId: event.itemId } }) });
        return;
      }
      case "content.delta":
        if (event.streamKind === "reasoning_text") next({ step: THINKING });
        else next({ step: { activity: "reply" }, replies: this.grown(turn, event) });
        return;
      case "item.completed":
        next({ step: THINKING, ...(event.itemType === "assistant_text" ? { skipping: false,
          replies: turn.replies.map((reply) => (!reply.done && reply.itemId === event.itemId ? { ...reply, text: event.text, done: true } : reply)) } : {}) });
        return;
      case "request.opened":
        next({ step: THINKING });
        return;
      case "context.summarizing":
        next({ step: event.active ? { activity: "summarizing" } : THINKING });
        return;
      default:
    }
  }

  private grown(turn: Turn, event: Extract<RuntimeEvent, { type: "content.delta" }>): readonly LiveReply[] {
    if (turn.skipping || !event.delta) return turn.replies;
    const at = turn.replies.findIndex((reply) => !reply.done && reply.itemId === event.itemId);
    if (at >= 0) return turn.replies.map((reply, index) => (index === at ? { ...reply, text: reply.text + event.delta } : reply));
    if (event.itemId !== undefined && turn.replies.some((reply) => reply.itemId === event.itemId)) return turn.replies;
    // The server opens a reply only once the one before it is over.
    return [...turn.replies.filter((reply) => reply.done), { itemId: event.itemId, turnId: event.turnId, botId: event.botId, text: event.delta, done: false }].slice(-MAX_REPLIES);
  }

  /** The conversation has this message now, so the words it was saved from are no longer live. */
  saved(threadId: string, message: { role?: string; kind?: string; turnId?: string; itemId?: string }): void {
    const turn = this.turns.get(threadId);
    if (!turn || message.role !== "bot" || message.kind !== "text") return;
    const at = turn.replies.findIndex((reply) => (message.itemId ? reply.itemId === message.itemId : !reply.itemId && reply.done));
    if (at >= 0) this.turns.set(threadId, { ...turn, replies: turn.replies.filter((_, index) => index !== at) });
  }

  /** Frames were missed: a reply under way has lost its middle, so it is drawn again only from its next beginning. */
  gap(): void {
    for (const [threadId, turn] of this.turns) this.turns.set(threadId, { ...turn, replies: [], skipping: true });
  }
}
