import { redactSecretsInText } from "../../shared/redact.ts";
import { FACE_MS } from "../terminal/faces.ts";
import { span, type Line } from "../terminal/style.ts";
import { drawLines, LiveLines } from "../terminal/terminal.ts";
import { BASE_THEME as THEME } from "../terminal/theme.ts";
import { EXIT, usageError } from "./args.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";
import { botComputer } from "./fleet.ts";
import { stepWords } from "./live.ts";
import { redactDeep } from "./output.ts";
import { roster } from "./roster.ts";
import { botRow, placeLine, teamLines, teamsOf, type Team } from "./views.ts";
import { Workspace } from "./workspace.ts";

const DRAW_MS = 100;

/** The teams in at most `rows` lines: idle bots give way first, and the last line says so. */
export function fitTeams(teams: readonly Team[], rows: number, draw: (teams: readonly Team[]) => Line[]): Line[] {
  const all = draw(teams);
  if (all.length <= rows) return all;
  const busy = teams.map((team) => ({ ...team, bots: team.bots.filter((bot) => bot.state !== "idle") })).filter((team) => team.bots.length);
  return [...draw(busy).slice(0, Math.max(0, rows - 1)), [span(" The rest does not fit in this window.", THEME.muted)]];
}

export async function watchStatus(ctx: VerbContext): Promise<VerbOutcome> {
  const terminal = ctx.output.json ? undefined : ctx.io.screen?.out;
  if (!terminal) throw usageError("status --watch draws in a terminal", "openmausbot events prints every change as a line of JSON");
  const client = await ctx.client();
  const environment = await client.json<Record<string, any>>("/.well-known/openmausbot/environment").catch(() => ({} as Record<string, any>));
  const work = new Workspace(client);
  const live = new LiveLines(terminal);
  let changed = true;
  let drawn = 0;
  let dropped = false;
  const lines = (now: number): Line[] => {
    const teams = redactDeep(teamsOf(roster({ bots: work.bots, sections: work.sections }), (bot) => botRow(bot, work.held, botComputer(bot))));
    const step = (threadId: string) => {
      const turn = work.turns.of(threadId);
      return turn && redactSecretsInText(stepWords(turn.step));
    };
    const place = [...placeLine(redactSecretsInText(environment.label ?? "MausBot"), client.baseUrl), ...(dropped ? [span("  Reconnecting…", THEME.warn)] : [])];
    return [place, [], ...fitTeams(teams, terminal.rows() - 4, (some) => teamLines(some, { columns: terminal.columns(), now, tick: Math.floor(now / FACE_MS), step }))];
  };
  const timer = setInterval(() => {
    const now = Date.now();
    if (!work.bots.length || (!changed && now - drawn < FACE_MS)) return;
    changed = false;
    drawn = now;
    live.draw(lines(now));
  }, DRAW_MS);
  try {
    for await (const _frame of work.frames(ctx.signal, { onDrop: () => { dropped = true; changed = true; }, onRead: () => { dropped = false; } })) changed = true;
  } finally {
    clearInterval(timer);
    live.clear();
  }
  if (work.bots.length) ctx.io.out(drawLines(terminal, lines(Date.now())));
  return { result: { ok: true }, exitCode: EXIT.done, human: [], printed: true };
}
