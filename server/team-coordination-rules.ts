import type { TeamCoordinationRules } from "../shared/department-reach.ts";

/** What a Team Cloud tells its admin portal about its departments and bots, for the Rules page's pickers: names only,
 * never a prompt, a person or who made a bot. */
export interface TeamRoster {
  departments: string[];
  bots: { id: string; name: string; department: string; chief: boolean }[];
  /** The AI models its bots can run on, by engine (driver kind), for the Roles card's model picker. */
  models?: { engine: string; id: string; label: string }[];
}

interface Held { rules: TeamCoordinationRules | null; fresh(): boolean }

let held: Held = { rules: null, fresh: () => false };
let roster: (() => TeamRoster) | null = null;
let models: (() => NonNullable<TeamRoster["models"]>) | null = null;

export function setTeamCoordinationRules(next: Held): void { held = next; }

/** The team's rules in force here. Security: kept rules never lapse because they only restrict, but `also` widens, so it
 * holds only while the admin portal has confirmed the rules recently. */
export function teamCoordinationRules(): TeamCoordinationRules | null {
  const { rules } = held;
  if (!rules?.bots || held.fresh()) return rules;
  const bots = Object.fromEntries(Object.entries(rules.bots).map(([id, { also: _also, ...rest }]) => [id, rest]));
  return { ...rules, bots };
}

export function setTeamRoster(read: (() => TeamRoster) | null): void { roster = read; }
export function setTeamModels(read: (() => NonNullable<TeamRoster["models"]>) | null): void { models = read; }
export const teamRoster = (): TeamRoster | null => {
  const read = roster?.();
  return read ? { ...read, ...(models ? { models: models() } : {}) } : null;
};
