// A department's people list is the live source of access on a Team Cloud. A person listed in a department who is an
// organization member (matched on their lowercased address, as bot sharing is) sees and chats with every bot of that
// department and its department group; a Lead edits those bots and looks after the department's people and brief.
// Nothing is written onto a bot: the list is read at check time, so a bot added later is covered and a person taken off
// the list loses the access at once. A person's own default bot is never covered, a hidden bot neither, and a bot open
// to everyone stays as open as it was.
// Security invariant: bots reach each other, and share a room, only with the same audience. The audience that rule
// compares is audienceOf here (the bot's own sharing widened by its department's people), so a department person never
// reads, through a bot they see, the words of a bot they cannot.
import { higherLevel, type BotAccessLevel } from "../shared/bot-access.ts";
import { botOwner, type OwnedBot } from "../shared/bot-owner.ts";
import type { DepartmentPerson } from "../shared/departments.ts";
import type { BotVisibility } from "../shared/wire.ts";
import { storedVisibility } from "./bot-visibility.ts";
import type { RequestAuth } from "./request-auth.ts";

export interface DepartmentBot { visibility?: unknown; section?: string; hidden?: boolean; defaultBot?: unknown }

export interface DepartmentAccessSource {
  /** Whether an address is an organization member (team-people.ts). */
  member(email: string): boolean;
  /** Every department's saved people, as they are now (section-context.ts departmentPeopleNow). */
  people(): Record<string, readonly DepartmentPerson[]>;
}

type Roster = Map<string, Map<string, "chat" | "edit">>;

/** Null anywhere but a Team Cloud, where no list gives access. The server sets it once as it starts (index.ts); this
 * file reads no data itself, so everything that compares audiences can import it. */
let source: DepartmentAccessSource | null = null;
/** The roster built from one reading of the saved people; a save hands back a new reading, and so a new roster. */
let built: { people: Record<string, readonly DepartmentPerson[]>; roster: Roster } | null = null;

/** Also called when the Organization's members change, so the roster is built again with who is a member now. */
export function configureDepartmentAccess(next: DepartmentAccessSource | null): void {
  source = next;
  built = null;
}

const address = (email: string | undefined | null): string => email?.trim().toLowerCase() ?? "";
const sectionOf = (section: string | undefined | null): string => section?.trim() || "";

/** Each department's organization members and what its list gives them. */
function roster(): Roster {
  const out: Roster = new Map();
  if (!source) return out;
  const saved = source.people();
  if (built?.people === saved) return built.roster;
  built = { people: saved, roster: out };
  for (const [section, people] of Object.entries(saved)) {
    const levels = new Map<string, "chat" | "edit">();
    for (const person of people) {
      const email = address(person.email);
      if (!email.includes("@") || !source.member(email)) continue;
      levels.set(email, person.lead || levels.get(email) === "edit" ? "edit" : "chat");
    }
    if (levels.size) out.set(section, levels);
  }
  return out;
}

/** What the department's list gives each organization member on it, by address. */
export function departmentStandings(section: string): ReadonlyMap<string, "chat" | "edit"> {
  return roster().get(sectionOf(section)) ?? new Map();
}

const covered = (bot: DepartmentBot): string => (bot.hidden || bot.defaultBot ? "" : sectionOf(bot.section));

/** What the bot's department gives this address: "none", "chat", or "edit" for a Lead. */
export function departmentLevel(bot: DepartmentBot, email: string | undefined): BotAccessLevel {
  const section = covered(bot);
  const who = address(email);
  return (section && who && roster().get(section)?.get(who)) || "none";
}

/** Whether this address leads the department: an organization member marked Lead on its list. */
export function leadsDepartment(email: string | undefined | null, section: string | undefined | null): boolean {
  const name = sectionOf(section);
  const who = address(email);
  return Boolean(name && who && roster().get(name)?.get(who) === "edit");
}

/** Whether this address is on the department's list as an organization member. */
export function inDepartment(email: string | undefined | null, section: string | undefined | null): boolean {
  const name = sectionOf(section);
  const who = address(email);
  return Boolean(name && who && roster().get(name)?.has(who));
}

/** Who may open a department's own group: the owner and admins, and anyone on that department's list; never someone who
 * only sees a bot filed there. */
export function mayOpenDepartmentGroup(auth: RequestAuth, section: string): boolean {
  if (auth.kind === "loopback") return auth.trust !== "service";
  if (auth.scopes.includes("admin")) return true;
  return auth.session.membershipAuthority === "team" && inDepartment(auth.session.email, section);
}

/** Whether the bot's department gives it to anyone but whoever looks after it: its shared chats then have readers. */
export function departmentShares(bot: DepartmentBot & OwnedBot): boolean {
  const section = covered(bot);
  const people = section ? roster().get(section) : undefined;
  if (!people?.size) return false;
  const owner = botOwner(bot);
  return [...people.keys()].some((email) => email !== owner);
}

/** Whether the bot also has individually added readers outside its department (excluding whoever looks after it). */
export function departmentHasExtraPeople(bot: DepartmentBot & OwnedBot): boolean {
  const stored = storedVisibility(bot.visibility);
  if (stored === "everyone" || stored === "admins") return false;
  const section = covered(bot);
  const people = section ? roster().get(section) : undefined;
  const owner = botOwner(bot);
  return stored.people.some((entry) => {
    const email = address(entry);
    return Boolean(email && email !== owner && !people?.has(email));
  });
}

/** Who sees the bot: its own sharing, and for a bot not open to everyone its department's people as well. */
export function audienceOf(bot: DepartmentBot): BotVisibility {
  const stored = storedVisibility(bot.visibility);
  if (stored === "everyone") return stored;
  const section = covered(bot);
  const people = section ? roster().get(section) : undefined;
  if (!people?.size) return stored;
  const own = stored === "admins" ? [] : stored.people;
  return { people: [...new Set([...own, ...people.keys()])] };
}

/** The higher of what the bot's sharing gives and what its department gives. */
export function withDepartmentLevel(shared: BotAccessLevel, bot: DepartmentBot, email: string | undefined): BotAccessLevel {
  return higherLevel(shared, departmentLevel(bot, email));
}

/** Who may change a department's people and brief: the owner and admins as before, and a Lead of that very department.
 * Security: the routes this guards are client-scoped (request-auth.ts), so this is their only gate. General ("") has no
 * Lead, and nothing wider (renaming or deleting a department, the coordination policy) is ever a Lead's. */
export function mayManageDepartment(auth: RequestAuth, section: string): boolean {
  if (auth.kind === "loopback") return auth.trust !== "service";
  if (auth.scopes.includes("admin")) return true;
  return auth.session.membershipAuthority === "team" && leadsDepartment(auth.session.email, section);
}
