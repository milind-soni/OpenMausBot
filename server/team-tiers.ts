// A Team Cloud's role tiers, from its admin portal's rules: which apps each member may connect and use, and which AI
// engines and models their turns may run on. Owners and
// admins are never in a tier. A member the rules name gets that tier, one they don't name gets the default tier when the
// rules set one, and otherwise only the team's own limits apply.
// Security: tiers only restrict. A member named for a tier the rules don't define gets no app at all, and kept rules stay
// in force while the portal can't be reached.
import { personKey } from "./person-key.ts";

export interface TeamTier { id: string; name: string; apps: "all" | readonly string[]; engines?: "all" | readonly string[]; models?: "all" | readonly string[] }
export interface TeamTiersRules { list: readonly TeamTier[]; people: Readonly<Record<string, string>>; default?: string }

const NO_APPS: TeamTier = { id: "", name: "", apps: [], engines: [], models: [] };

let tiers = new Map<string, TeamTier>();
let people = new Map<string, string>();
let fallback: string | undefined;

export function setTeamTiers(rules: TeamTiersRules | null): void {
  tiers = new Map((rules?.list ?? []).map((tier) => [tier.id, tier]));
  people = new Map(Object.entries(rules?.people ?? {}).map(([email, tier]) => [personKey({ id: "", email }), tier]));
  fallback = rules?.default;
}

/** The tier a person's turns and connections are held to, or null where only the team's own limits apply. */
export function teamTierFor(person: string | null | undefined, admin: (person: string) => boolean): TeamTier | null {
  if (!person || admin(person)) return null;
  const id = people.get(person) ?? fallback;
  if (id === undefined) return null;
  return tiers.get(id) ?? NO_APPS;
}

/** Whether a tier lets its people connect and use this app. */
export function tierAllowsApp(tier: TeamTier | null, slug: string): boolean {
  return !tier || tier.apps === "all" || tier.apps.includes(slug);
}

/** A model entry allows that model and its dated or sized versions: "claude-sonnet" allows "claude-sonnet-4-5". */
const modelMatches = (entry: string, model: string) => {
  const want = entry.toLowerCase(), have = model.toLowerCase();
  return have === want || [..."-/:."].some((mark) => have.startsWith(want + mark));
};

/** Whether a tier lets its people's turns run on this engine (its driver kind) and model. */
export function tierAllowsModel(tier: TeamTier | null, driverKind: string, model: string | undefined): boolean {
  if (!tier) return true;
  if (tier.engines && tier.engines !== "all" && !tier.engines.includes(driverKind)) return false;
  if (!tier.models || tier.models === "all") return true;
  return model !== undefined && tier.models.some((entry) => modelMatches(entry, model));
}
