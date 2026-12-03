import { departmentChiefs, departmentWall, speaksForDepartment, type ReachBot } from "../shared/department-reach.ts";
import type { DepartmentCoordination, DepartmentReach } from "../shared/departments.ts";
import { peerName, reachablePeers, setDepartmentWall } from "./peer-roster.ts";

export interface WallBot extends ReachBot { name: string }

export interface DepartmentWallDeps<T extends WallBot> {
  bots(): readonly T[];
  coordination(): DepartmentCoordination;
}

export type DepartmentWallHost = ReturnType<typeof createDepartmentWall>;

const departmentName = (bot: Pick<WallBot, "section">): string => peerName(bot.section?.trim() || "") || "General";

export function createDepartmentWall<T extends WallBot>(deps: DepartmentWallDeps<T>) {
  const reach = (): DepartmentReach => deps.coordination().reach ?? "open";
  const chiefOf = (department: string): string | null => {
    const chief = departmentChiefs(deps.bots(), department)[0];
    return chief ? peerName(chief.name) : null;
  };
  return {
    reach,
    allows(from: WallBot, target: WallBot): boolean {
      return departmentWall(from, target, reach(), deps.bots()) === null;
    },
    /** Why the rule stopped this hand-off, in words for the bot, naming who to hand it to instead; null when it did not. */
    refusal(from: WallBot, target: WallBot): string | null {
      const wall = departmentWall(from, target, reach(), deps.bots());
      if (!wall) return null;
      const [name, theirs, mine] = [peerName(target.name), departmentName(target), departmentName(from)];
      if (wall === "closed") {
        return `${name} is in ${theirs}, and this team's departments don't hand work to each other, so nothing was sent. Tell the person in one plain sentence: "${name} is in ${theirs}, which ${mine}'s bots can't reach; an admin can change that in the Team map."`;
      }
      const chief = wall === "through-own-chief" ? chiefOf(from.section?.trim() || "") : chiefOf(target.section?.trim() || "");
      const instead = chief ? ` Hand it to ${chief} instead, ${wall === "through-own-chief" ? `${mine}'s` : `${theirs}'s`} Chief, and say what you need from ${theirs}.` : "";
      return `${name} is in ${theirs}, and departments on this team reach each other through their Chiefs, so nothing was sent.${instead}`;
    },
    /** What a bot's overview says about its reach while a rule limits it; undefined while nothing does. */
    overview(bot: WallBot): { reach: "chiefs" | "closed"; across: string[]; through: string | null } | undefined {
      const rule = reach(), department = bot.section?.trim() || "";
      if (rule === "open" || !department || bot.defaultBot) return undefined;
      const across = reachablePeers(deps.bots(), bot).filter((peer) => (peer.section?.trim() || "") !== department && peer.section?.trim()).map((peer) => peerName(peer.name));
      return { reach: rule, across, through: speaksForDepartment(bot, deps.bots()) ? null : chiefOf(department) };
    },
    /** One line for a bot's system prompt saying how its department reaches the others; empty when nothing limits it. */
    prompt(bot: WallBot): string {
      const rule = reach(), department = bot.section?.trim() || "";
      if (rule === "open" || !department || bot.defaultBot) return "";
      if (rule === "closed") return `This team's departments don't hand work to each other: work with the bots in ${departmentName(bot)}, and tell the person when something needs another department.`;
      if (speaksForDepartment(bot, deps.bots())) return `Departments on this team reach each other through their Chiefs: you speak for ${departmentName(bot)}, so hand work for another department to its Chief.`;
      const chief = chiefOf(department);
      return `Departments on this team reach each other through their Chiefs: hand work for another department to ${chief ?? "your department's Chief"}, ${departmentName(bot)}'s Chief, and say what you need.`;
    },
  };
}

/** What a Team Cloud's department rule starts as, decided once: "open" for a team that already has departments, so it
 * keeps working as it did, and "chiefs" for one that has none yet. Null when the rule is already set. */
export function firstDepartmentReach(coordination: DepartmentCoordination, departments: readonly string[]): DepartmentReach | null {
  if (coordination.reach) return null;
  return departments.some((name) => name.trim()) ? "open" : "chiefs";
}

/** Decides a Team Cloud's first rule, then makes the rule the one every reach check asks. */
export function startDepartmentWall<T extends WallBot>(deps: DepartmentWallDeps<T> & {
  teamCloud: boolean;
  departments(): readonly string[];
  save(coordination: DepartmentCoordination): void;
}): DepartmentWallHost {
  const current = deps.coordination();
  const first = deps.teamCloud ? firstDepartmentReach(current, deps.departments()) : null;
  if (first) deps.save({ ...current, reach: first });
  const host = createDepartmentWall(deps);
  setDepartmentWall(host);
  return host;
}
