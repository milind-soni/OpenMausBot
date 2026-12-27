import type { Mood } from "../terminal/faces.ts";

type Rec = Record<string, any>;

export type BotState = "idle" | "working" | "waiting on you" | "waiting on teammates" | "paused" | "failed";

export function botState(bot: Rec, held: ReadonlySet<string> | null): BotState {
  if (held?.has(bot.id)) return "paused";
  if (bot.activity === "dead" || bot.activity === "no-signal") return "failed";
  if (bot.activity === "waiting-on-you") return "waiting on you";
  if (bot.busy || bot.activity === "working") return "working";
  if (bot.waitingForTeammates) return "waiting on teammates";
  return "idle";
}

const MOODS: Record<BotState, Mood> = {
  idle: "idle", working: "working", "waiting on you": "waiting", "waiting on teammates": "idle", paused: "paused", failed: "failed",
};
export const moodOf = (state: BotState): Mood => MOODS[state];

export interface RosterGroup {
  /** None for the bots that lead the list: the Chief, the pinned ones and those in no team. */
  title: string | null;
  bots: Rec[];
  rooms: Rec[];
}

const busy = (bot: Rec): boolean => Boolean(bot.busy) || bot.activity === "working" || bot.activity === "waiting-on-you";
const busyFirst = (bots: readonly Rec[]): Rec[] => [...bots.filter(busy), ...bots.filter((bot) => !busy(bot))];

/** The bots and rooms in the order the app's sidebar has them. `pins`: pinned bots lead the list instead of their team. */
export function roster(fleet: { bots?: readonly Rec[]; groups?: readonly Rec[]; sections?: readonly string[] }, { pins = false } = {}): RosterGroup[] {
  const bots = (fleet.bots ?? []).filter((bot) => !bot.hidden && !(bot.defaultBot && bot.sidebarHidden));
  const rooms = (fleet.groups ?? []).filter((room) => !room.dm);
  const chief = bots.find((bot) => bot.chiefOfStaff && !bot.section);
  const others = bots.filter((bot) => bot !== chief);
  const pinned = pins ? others.filter((bot) => bot.pinned) : [];
  const rest = others.filter((bot) => !pinned.includes(bot));
  const teams = [...new Set([...(fleet.sections ?? []), ...[...rest, ...rooms].map((one) => one.section)].filter((name): name is string => Boolean(name)))];
  return [
    { title: null, bots: [...(chief ? [chief] : []), ...busyFirst(pinned), ...busyFirst(rest.filter((bot) => !bot.section))], rooms: [] },
    ...teams.map((team) => {
      const members = rest.filter((bot) => bot.section === team);
      return { title: team, bots: [...members.filter((bot) => bot.chiefOfStaff), ...busyFirst(members.filter((bot) => !bot.chiefOfStaff))],
        rooms: rooms.filter((room) => room.section === team) };
    }),
    { title: "Group chats", bots: [], rooms: rooms.filter((room) => !room.section) },
  ].filter((group) => group.bots.length || group.rooms.length);
}
