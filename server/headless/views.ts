import { botColour, face, type Mood } from "../terminal/faces.ts";
import { hang, span, wrap, type Line, type Style } from "../terminal/style.ts";
import type { Terminal } from "../terminal/terminal.ts";
import { BASE_THEME as THEME } from "../terminal/theme.ts";
import { botState, moodOf, type BotState, type RosterGroup } from "./roster.ts";
import { ago, columnsFor, elapsed, marked, onDay, prose, READABLE, startOfId, type Column } from "./view.ts";

type Rec = Record<string, any>;

const STATE: Record<BotState, Style> = {
  idle: THEME.muted, paused: THEME.muted, working: THEME.good, "waiting on you": THEME.warn, "waiting on teammates": {}, failed: THEME.bad,
};
const MOST_CHATS = 3;
/** From here a list has room for where each bot works. */
const ROOMY = 90;

const words = (text: string | null | undefined, style?: Style): Line => (text ? [span(text, style)] : []);
const muted = (text: string | null | undefined): Line => words(text, THEME.muted);
const indented = (line: Line): Line => (line.length ? [span(" "), ...line] : []);
const width = (terminal: Terminal): number => terminal.columns() - 1;
const hint = (text: string, terminal: Terminal): Line[] => wrap(prose(text, THEME.muted), width(terminal)).map(indented);

export interface BotRow {
  id: string;
  name: string;
  role: string;
  colour: number;
  state: BotState;
  computer: string;
  /** The conversations it works in now, newest first. */
  chats: Array<{ threadId: string; title: string; since: number | null }>;
  at: number | null;
}

export interface Team { title: string | null; bots: BotRow[] }

export function botRow(bot: Rec, held: ReadonlySet<string> | null, computer = ""): BotRow {
  const tasks: Rec[] = bot.tasks ?? [];
  const active = tasks.filter((task) => task.busy || task.activity === "waiting-on-you").sort((a, b) => (b.turnStartedAt ?? 0) - (a.turnStartedAt ?? 0));
  const newest = Math.max(0, ...tasks.map((task) => Number(task.updatedAt ?? task.createdAt) || 0));
  return {
    id: bot.id, name: bot.name, role: bot.title ?? "", colour: botColour(bot), state: botState(bot, held), computer,
    chats: active.map((task) => ({ threadId: task.threadId, title: task.title ?? "", since: task.turnStartedAt ?? null })),
    at: newest || null,
  };
}

export const teamsOf = (groups: readonly RosterGroup[], row: (bot: Rec) => BotRow): Team[] =>
  groups.filter((group) => group.bots.length).map((group) => ({ title: group.title, bots: group.bots.map(row) }));

/** What a running conversation is doing, when a live view knows. */
export type StepOf = (threadId: string) => string | undefined;

export interface TeamLook { columns: number; now: number; tick?: number; step?: StepOf }

const TEAM: readonly Column[] = [{ flex: true }, { flex: true }, { flex: true }, { right: true }, {}];
/** A bot by its face and name. */
const named = (bot: { name: string; colour: number }, mood: Mood = "idle", tick = 0): Line => [...face(bot.colour, mood, tick), span(` ${bot.name}`, THEME.strong)];

/** Every bot under its team, in the same columns from the first to the last. */
export function teamLines(teams: readonly Team[], { columns, now, tick = 0, step }: TeamLook): Line[] {
  const all = teams.flatMap((team) => team.bots);
  const doubled = new Set(all.map((bot) => bot.name.toLowerCase()).filter((name, at, names) => names.indexOf(name) !== at));
  const rowsOf = (bot: BotRow): Line[][] => {
    const [first, ...others] = bot.chats.slice(0, MOST_CHATS);
    const doing = (chat: BotRow["chats"][number] | undefined): Line => {
      const now = chat && bot.state === "working" ? step?.(chat.threadId) : undefined;
      return now ? words(now) : words(bot.state, STATE[bot.state]);
    };
    const since = (chat: BotRow["chats"][number]) => (chat.since ? elapsed(now - chat.since, step !== undefined) : "");
    return [
      [[...named(bot, moodOf(bot.state), tick), ...(doubled.has(bot.name.toLowerCase()) ? muted(` ${bot.id}`) : [])],
        doing(first), first ? muted(first.title) : [], first ? words(since(first)) : muted(ago(bot.at, now)), columns >= ROOMY && bot.computer !== "auto" ? muted(bot.computer) : []],
      ...others.map((chat) => [[], doing(chat), muted(chat.title), words(since(chat))]),
    ];
  };
  const layout = columnsFor(all.flatMap(rowsOf), columns - 1, TEAM);
  return teams.flatMap((team, at) => [
    ...(at > 0 ? [[]] : []),
    ...(team.title ? [indented(words(team.title, THEME.muted))] : []),
    ...team.bots.flatMap(rowsOf).map((row) => indented(layout(row))),
  ]);
}

export const placeLine = (place: string, url: string): Line => [span(` ${place}`, THEME.strong), span(`  ${url.replace(/^https?:\/\//, "")}`, THEME.muted)];

export interface StatusData { place: string; url: string; teams: Team[]; pausedKnown: boolean; now: number }

export function statusLines({ place, url, teams, pausedKnown, now }: StatusData, terminal: Terminal): Line[] {
  return [
    placeLine(place, url), [],
    ...(teams.length ? teamLines(teams, { columns: terminal.columns(), now }) : hint("No bots yet. Make one with openmausbot new-bot NAME", terminal)),
    ...(pausedKnown || !teams.length ? [] : [[], ...hint("To see which bots are paused, sign in with openmausbot login", terminal)]),
  ];
}

export interface RosterData { teams: Array<{ title: string | null; bots: Array<BotRow & { model: string }> }>; now: number }

export function rosterLines({ teams, now }: RosterData, terminal: Terminal): Line[] {
  if (!teams.length) return hint("No bots yet. Make one with openmausbot new-bot NAME", terminal);
  const row = (bot: RosterData["teams"][number]["bots"][number]): Line[] => [named(bot, moodOf(bot.state)), words(bot.role), muted(bot.model),
    bot.state === "idle" ? muted(ago(bot.at, now)) : words(bot.state, STATE[bot.state])];
  const layout = columnsFor(teams.flatMap((team) => team.bots.map(row)), width(terminal), [{ flex: true }, { flex: true }, { flex: true }, {}]);
  return teams.flatMap((team, at) => [
    ...(at > 0 ? [[]] : []), ...(team.title ? [indented(muted(team.title))] : []), ...team.bots.map((bot) => indented(layout(row(bot)))),
  ]);
}

export interface BotData { bot: BotRow; team: string | null; model: string; approvals: string; chats: Array<{ title: string; state: string; at: number | null }>; now: number }

const MOST_LISTED = 8;

export function botLines({ bot, team, model, approvals, chats, now }: BotData, terminal: Terminal): Line[] {
  const facts: Array<[string, Line]> = [
    ["Now", words(bot.state, STATE[bot.state])], ["Team", words(team)], ["Model", words(model)], ["Approvals", words(approvals)],
    ["Computer", words(bot.computer)], ["Id", muted(bot.id)],
  ];
  const layout = columnsFor(facts.map(([label, value]) => [muted(label), value]), width(terminal), [{}, { flex: true }]);
  const listed = chats.slice(0, MOST_LISTED);
  const rows = listed.map((chat) => [words(chat.title || "Untitled"), words(chat.state === "idle" ? "" : chat.state, chat.state === "working" ? THEME.good : THEME.muted), muted(ago(chat.at, now))]);
  const threads = columnsFor(rows, width(terminal), [{ flex: true }, {}, { right: true }]);
  return [
    [span(" "), ...named(bot, moodOf(bot.state)), ...muted(bot.role && `  ${bot.role}`)], [],
    ...facts.filter(([, value]) => value.length).map(([label, value]) => indented(layout([muted(label), value]))),
    ...(rows.length ? [[], indented(muted("Conversations")), ...rows.map((row) => indented(threads(row)))] : []),
    ...(chats.length > listed.length ? hint(`openmausbot threads list "${bot.name}" shows all ${chats.length}`, terminal) : []),
  ];
}

export interface RoomRow { id: string; name: string; working: boolean; members: Array<{ name: string; colour: number }>; team: string | null; at: number | null }

export function roomLines(rooms: readonly RoomRow[], terminal: Terminal): Line[] {
  if (!rooms.length) return hint("No rooms yet. Make one with openmausbot new-channel NAME --members A,B", terminal);
  const faces = (room: RoomRow): Line => room.members.slice(0, 4).flatMap((member) => face(member.colour, room.working ? "working" : "idle"));
  const rows = rooms.map((room): Line[] => [faces(room), words(room.name, THEME.strong), muted(room.members.map((member) => member.name).join(", ")),
    room.working ? words("working", THEME.good) : muted(ago(room.at))]);
  const layout = columnsFor(rows, width(terminal), [{}, { flex: true }, { flex: true }, { right: true }]);
  return rows.map((row) => indented(layout(row)));
}

export interface EngineRow { id: string; name: string; state: string; default: string; models: Array<{ id: string; label: string; older: boolean }> }

const MOST_MODELS = 10;
const MODEL: readonly Column[] = [{}, { flex: true }, {}];
const modelRow = (engine: EngineRow, model: EngineRow["models"][number]): Line[] =>
  [words(`${engine.id}/${model.id}`), muted(model.label === model.id ? "" : model.label), model.id === engine.default ? words("default", THEME.good) : []];

const TROUBLE: Readonly<Record<string, string>> = { "key refused": "Key refused", "not signed in": "Not signed in" };
const NOT_SET_UP = "Not set up";
/** What keeps an engine from being used. */
const whyNot = (engine: EngineRow): string | undefined => (engine.state === "available" ? undefined : TROUBLE[engine.state] ?? NOT_SET_UP);

/** The engines that can be used now, each model as `set-model` takes it; the rest by name. */
export function modelLines(engines: readonly EngineRow[], terminal: Terminal): Line[] {
  const ready = engines.filter((engine) => !whyNot(engine));
  const lists = ready.map((engine) => {
    const current = engine.models.filter((model) => !model.older || model.id === engine.default);
    return { engine, shown: current.slice(0, MOST_MODELS), more: engine.models.length - Math.min(current.length, MOST_MODELS) };
  });
  const layout = columnsFor(lists.flatMap(({ engine, shown }) => shown.map((model) => modelRow(engine, model))), width(terminal), MODEL);
  const others = [...Object.values(TROUBLE), NOT_SET_UP].map((why) => ({ why, names: engines.filter((engine) => whyNot(engine) === why).map((engine) => engine.name).join(", ") })).filter(({ names }) => names);
  return [
    ...lists.flatMap(({ engine, shown, more }, at) => [
      ...(at > 0 ? [[]] : []),
      indented(words(engine.name, THEME.strong)),
      ...shown.map((model) => indented(layout(modelRow(engine, model)))),
      ...(more > 0 ? hint(`${more} more: openmausbot models ${engine.id}`, terminal) : []),
    ]),
    ...(ready.length ? [] : hint("No engine is ready. Set one up with openmausbot engine set KIND --key-env VAR", terminal)),
    ...(others.length ? [[]] : []),
    ...others.flatMap(({ why, names }) => hang([span(` ${why}: `, why === NOT_SET_UP ? THEME.muted : THEME.warn)], [span("  ")], muted(names), Math.min(READABLE, terminal.columns()))),
  ];
}

/** Every model of one engine, and what keeps the engine from being used. */
export function engineLines(engine: EngineRow, terminal: Terminal): Line[] {
  const rows = engine.models.map((model) => modelRow(engine, model));
  const layout = columnsFor(rows, width(terminal), MODEL);
  const why = whyNot(engine);
  return [indented([...words(engine.name, THEME.strong), ...words(why && `  ${why}`, THEME.warn)]), ...rows.map((row) => indented(layout(row)))];
}

export interface ChatRow { id: string; title: string; state: "working" | "archived" | "idle"; open: boolean; at: number | null }

export function threadLines({ name, chats, now }: { name: string; chats: readonly ChatRow[]; now: number }, terminal: Terminal): Line[] {
  if (!chats.length) return hint(`${name} has no conversations.`, terminal);
  const rows = chats.map((chat): Line[] => [chat.open ? words("›", THEME.accent) : [span(" ")], words(chat.title || "Untitled", chat.state === "archived" ? THEME.muted : undefined),
    words(chat.state === "idle" ? "" : chat.state, chat.state === "working" ? THEME.good : THEME.muted), muted(ago(chat.at, now)), muted(startOfId(chat.id))]);
  const layout = columnsFor(rows, width(terminal), [{}, { flex: true }, {}, { right: true }, {}]);
  return rows.map((row) => indented(layout(row)));
}

export interface ServerRow { name: string; url: string; label: string; reach: string; current: boolean; expiresAt: number }

export function serverLines(servers: readonly ServerRow[], terminal: Terminal): Line[] {
  if (!servers.length) return hint("No saved servers. Sign in with openmausbot login", terminal);
  const rows = servers.map((server): Line[] => [server.current ? words("›", THEME.accent) : [span(" ")], words(server.name, THEME.strong), words(server.label), muted(server.url),
    muted(server.reach), muted(server.expiresAt ? `until ${onDay(server.expiresAt)}` : "")]);
  const layout = columnsFor(rows, width(terminal), [{}, {}, { flex: true }, { flex: true }, {}, {}]);
  return rows.map((row) => indented(layout(row)));
}

export interface TokenRow { id: string; name: string; scope: string; until: string; used: string }

export function tokenLines(tokens: readonly TokenRow[], terminal: Terminal): Line[] {
  if (!tokens.length) return hint("No access tokens. Make one with openmausbot token create NAME --out FILE", terminal);
  const rows = tokens.map((token): Line[] => [words(token.name, THEME.strong), words(token.scope), muted(`until ${token.until}`), muted(token.used && `used ${token.used}`), muted(token.id)]);
  const layout = columnsFor(rows, width(terminal), [{ flex: true }, {}, {}, {}, {}]);
  return rows.map((row) => indented(layout(row)));
}

export type PlanKind = "created" | "changed" | "deleted" | "kept";
export interface PlanStep { line: string; kind: PlanKind }
type Counts = Record<"created" | "changed" | "deleted", number>;

const PLAN_MARKS: Record<PlanKind, [string, Style, Style?]> = {
  created: ["+", THEME.good], changed: ["~", THEME.warn], deleted: ["-", THEME.bad], kept: ["·", THEME.muted, THEME.muted],
};
const counted = (counts: Counts, said: Record<keyof Counts, string>): string =>
  (["created", "changed", "deleted"] as const).filter((kind) => counts[kind]).map((kind) => `${counts[kind]} ${said[kind]}`).join(", ");

/** What a team file changes, a mark for each line, then what it comes to. */
export function planLines({ steps, ahead, done, next }: { steps: readonly PlanStep[]; ahead?: Counts; done?: Counts; next?: string }, terminal: Terminal): Line[] {
  const columns = terminal.columns();
  return [
    ...steps.flatMap(({ line, kind }) => marked(PLAN_MARKS[kind][0], PLAN_MARKS[kind][1], line, columns, PLAN_MARKS[kind][2])),
    ...(steps.length ? [[]] : []),
    ...(ahead ? marked(" ", {}, counted(ahead, { created: "to create", changed: "to change", deleted: "to delete" }), columns)
      : marked("✓", THEME.good, (done && counted(done, { created: "created", changed: "changed", deleted: "deleted" })) || "Nothing to change", columns)),
    ...(next ? marked(" ", {}, next, columns, THEME.muted) : []),
  ];
}

export interface PlaceRow { name: string; colour: number; computer: string; cloud: string }

export function computerLines(rows: readonly PlaceRow[], terminal: Terminal): Line[] {
  if (!rows.length) return hint("No bots yet. Make one with openmausbot new-bot NAME", terminal);
  const lines = rows.map((row): Line[] => [named(row), words(row.computer), words(row.cloud, /run|ready|awake/i.test(row.cloud) ? THEME.good : THEME.muted)]);
  const layout = columnsFor(lines, width(terminal), [{ flex: true }, {}, {}]);
  return lines.map((row) => indented(layout(row)));
}

export interface DoctorData { server: string; url: string; ready: boolean; who: string; engines: string; browser: string | null; problems: string[]; warnings: string[] }

/** One mark a line, what is wrong last with what to do about it. */
export function doctorLines({ server, url, ready, who, engines, browser, problems, warnings }: DoctorData, terminal: Terminal): Line[] {
  const columns = Math.min(READABLE + 10, terminal.columns());
  const mark = (sign: string, style: Style, line: Line) => hang([span(" "), span(sign, style), span(" ")], [span("   ")], line, columns);
  const good = (line: Line) => mark("✓", THEME.good, line);
  return [
    ...(ready ? good : (line: Line) => mark("✗", THEME.bad, line))([span(server, THEME.strong), span(` at ${url.replace(/^https?:\/\//, "")}`)]),
    ...good([span(who)]),
    ...(engines ? good([span(`Ready to answer: ${engines}`)]) : []),
    ...(browser ? good([span(`Bots have a browser${browser}`)]) : []),
    ...warnings.flatMap((line) => mark("!", THEME.warn, prose(line))),
    ...problems.flatMap((line) => mark("✗", THEME.bad, prose(line))),
  ];
}
