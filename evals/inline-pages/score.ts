import { bareToolName } from "../tool-choice/score.ts";

export interface PageCase {
  id: string;
  page: boolean;
  text: string;
  why: string;
  /** A widget node the answer must hold instead, such as "Chart". */
  widget?: string;
}

/** A tool step as the conversation keeps it. */
export interface ToolStep {
  name: string;
  ok?: boolean;
  input?: string;
  output?: string;
}

export interface PageTurn {
  /** False for a turn still running at its deadline. */
  finished: boolean;
  steps: readonly ToolStep[];
  /** The pages the conversation shows. */
  pages: ReadonlyArray<{ fit?: boolean }>;
  widgets?: readonly unknown[];
}

export interface PageScore {
  pass: boolean;
  shown: boolean;
  /** Shown in the reply, not in a card of its own. */
  fit: boolean;
  checked: boolean;
}

/** Whether a widget tree holds a node of this type anywhere. */
function holds(node: unknown, type: string): boolean {
  if (Array.isArray(node)) return node.some((child) => holds(child, type));
  if (!node || typeof node !== "object") return false;
  return (node as { type?: unknown }).type === type || Object.values(node).some((value) => holds(value, type));
}

/** The check a call shows the page of. Such a call leaves the page out, so its stored input is short enough to be whole. */
function shownCheck(input: string | undefined): string | undefined {
  try {
    const id = (JSON.parse(input ?? "") as { check_id?: unknown }).check_id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether every page the bot put up had passed a check first: by the check's id, or given again right after it passed.
 * Told by what the tool answered, never by the page, whose own words can say anything. */
function checkedFirst(steps: readonly ToolStep[]): boolean {
  const passed = new Set<string>();
  let shown = 0;
  let justPassed = false;
  for (const step of steps) {
    if (bareToolName(step.name) !== "show_html") continue;
    const answer = step.ok === false ? "" : step.output ?? "";
    const ready = /Ready to show: call show_html with check_id \\*"(chk_\w+)/.exec(answer)?.[1];
    if (ready) passed.add(ready);
    else if (/\b(?:Shown as|Updated) app /.test(answer)) {
      const id = shownCheck(step.input);
      if (id ? !passed.has(id) : !justPassed) return false;
      shown += 1;
    }
    justPassed = ready !== undefined;
  }
  return shown > 0;
}

/** A use passes when the bot checked its page and then showed it; a near miss passes with no page, and with the widget it
 * names when it names one (a chart case passes on a chart, never on a table or words). A turn that did not end passes
 * nothing. */
export function scorePage(item: Pick<PageCase, "page" | "widget">, turn: PageTurn): PageScore {
  const shown = turn.pages.length > 0;
  const checked = checkedFirst(turn.steps);
  const right = item.page ? shown && checked : !shown && (!item.widget || holds(turn.widgets, item.widget));
  return { pass: turn.finished && right, shown, fit: turn.pages.some((page) => page.fit === true), checked };
}
