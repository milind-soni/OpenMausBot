// About me, the profile every bot reads: facts bots learn into it, and lines a person asks a bot to forget.
import { appendAboutMe, commitLearned, planLearned } from "./profile-learned.ts";

const LEARNED_PREFIX = /^\s*-\s*\d{4}-\d{2}-\d{2} · learned by [^·\n]* · /;
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;

/** A learned line is judged by its fact, never by the bot that learned it. */
export function withoutMentionedLines(aboutMe: string, mentions: (text: string) => boolean): { text: string; removed: string[] } {
  const removed: string[] = [];
  const kept = aboutMe.split("\n").filter((line) => {
    const fact = line.replace(LEARNED_PREFIX, "").replace(BULLET, "").trim();
    if (!fact || !mentions(fact)) return true;
    removed.push(fact);
    return false;
  });
  return { text: kept.join("\n"), removed };
}

type Plan = (current: string) => { next: string; count: number } | null;

export interface AboutMeDeps {
  read(): string;
  write(text: string): void;
  /** Clients are told after the learned facts are recorded, so a reload sees both. */
  changed(): void;
  today(): string;
  /** A Team Cloud keeps one About me per person, found from the memory layer of their conversation, and so does a
   * member's own conversation on a self-hosted server. Null means this layer is nobody's, so the server's one About me
   * (the owner's) takes the facts as before; a number, including 0, means the person's own took them; "full" means
   * their own has no room left and nothing was saved. */
  person?: (layer: string, plan: Plan) => number | "full" | null;
}

export type AboutMe = ReturnType<typeof createAboutMe>;

export function createAboutMe(deps: AboutMeDeps) {
  const learnPlan = (from: { botId: string; botName: string }, texts: readonly string[], ownProfile = false) => {
    let facts: ReturnType<typeof planLearned> = [];
    const plan: Plan = (current) => {
      facts = planLearned(from, texts, current, deps.today(), undefined, ownProfile);
      const next = appendAboutMe(current, facts.map((fact) => fact.line));
      return facts.length && next !== null ? { next, count: facts.length } : null;
    };
    return { plan, facts: () => facts };
  };
  return {
    /** `ownProfile`: the layer handed in is one person's own, so the server's forgotten and removed records are not
     * applied to it (profile-learned.ts planLearned). It is refused for the server's own About me, which those records
     * are, so the flag can never quietly lift the person's own forget there. */
    learn(from: { botId: string; botName: string }, texts: readonly string[], opts?: { ownProfile?: boolean }): number | "full" {
      const ownProfile = opts?.ownProfile === true;
      if (deps.person) {
        const count = deps.person(from.botId, learnPlan(from, texts, ownProfile).plan);
        // Their own About me took them, so the settings screens of that person's own devices are told too. The owner's
        // list of learned facts stays the owner's: commitLearned is for the one About me only.
        if (count !== null) {
          if (count !== "full" && count) deps.changed();
          return count;
        }
      }
      // The server's one About me is the profile those records are about, so they gate it whatever was asked for.
      const { plan, facts } = learnPlan(from, texts);
      const planned = plan(deps.read());
      if (!planned) return 0;
      deps.write(planned.next);
      commitLearned(facts());
      deps.changed();
      return planned.count;
    },
    /** The facts removed from the About me of the person whose conversation `layer` is. */
    forget(layer: string, mentions: (text: string) => boolean): string[] {
      let removed: string[] = [];
      const plan: Plan = (current) => {
        const kept = withoutMentionedLines(current, mentions);
        removed = kept.removed;
        return kept.removed.length ? { next: kept.text, count: kept.removed.length } : null;
      };
      if (deps.person && deps.person(layer, plan) !== null) {
        if (removed.length) deps.changed();
        return removed;
      }
      const planned = plan(deps.read());
      if (!planned) return [];
      deps.write(planned.next);
      deps.changed();
      return removed;
    },
  };
}
