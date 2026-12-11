// app_settings about and doctor for this server: gathers the facts the setup check reads, all by looking only.
import { readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";

import { type AppConfig, skillAuthoringEnabled } from "../config.ts";
import type { ProviderSnapshot } from "../contracts.ts";
import { defaultChecks, runDoctor } from "../doctor/run.ts";
import { doctorSummary } from "../doctor/start.ts";
import { runSelfDoctor, selfReportText, type SelfComputer, type SelfDoctorFacts, type SelfPlace, type Viewer } from "../self-doctor.ts";
import { guideRoutes, routePage, selfHelpAbout } from "../self-help.ts";
import { selfHelpFeatureLines } from "../self-help-features.ts";
import { skillsLibraryEnabled } from "../skill-library.ts";
import type { UpdateCheck } from "../update-check.ts";

/** The data doctor's full SQLite check of messages.db can take a long while on a big folder; its start-up result stands in. */
const SLOW_DATA_CHECKS = new Set(["messages-db"]);
const PAGE_CHARS = 400_000;

type Turn = { botId: string; threadId: string; generation: string };

/** Each pair of settings that cannot both hold, said by name; the values are never read beyond on or off. */
export function contradictions(cfg: Pick<AppConfig, "features">): string[] {
  const found: string[] = [];
  if (cfg.features?.skillReview !== false && !skillAuthoringEnabled(cfg as AppConfig)) {
    found.push("Skill review is on, but bots may not draft skills (skillAuthoring is off), so no review runs.");
  }
  const sharing = cfg.features?.shareLearnedSkills;
  if ((sharing === "ask" || sharing === "auto") && !skillsLibraryEnabled(cfg as AppConfig)) {
    found.push(`Sharing learned skills is set to "${sharing}", but the skills library is off, so nothing is shared.`);
  }
  return found;
}

export interface SelfHelpHostDeps {
  cfg(): AppConfig;
  dataDir: string;
  version: string;
  now?: () => number;
  /** Every bot, with the engine saved in its settings. */
  bots(): ReadonlyArray<{ id: string; name: string; modelSelection?: { instanceId?: string } }>;
  /** The engine this conversation runs on, when it is not its bot's saved one. */
  turnEngine?(turn: Turn): string | undefined;
  instances(): ReadonlyArray<{ instanceId: string; displayName?: string; driverKind: string }>;
  snapshot(instanceId: string): ProviderSnapshot | undefined;
  /** Why an engine can't run and how to connect it, as Settings' provider card says it. */
  hint?(instanceId: string): { why: string; connect: string };
  latest(): Promise<UpdateCheck>;
  /** The built-in openmausbot-docs guide, as the skill ships it. */
  guide(): string | null;
  /** This install's docs folder, when it ships one (a checkout does; a packaged app does not). */
  docsDir?: string;
  /** The turn is the owner's own; any other turn sees only its own things. */
  owner(turn: Turn): boolean;
  computers(turn: Turn): readonly SelfComputer[];
  places(): readonly SelfPlace[];
}

export function createSelfHelpHost(deps: SelfHelpHostDeps) {
  const facts = (turn: Turn): SelfDoctorFacts => ({
    version: deps.version,
    now: deps.now ?? Date.now,
    bots: () => {
      const runsOn = deps.turnEngine?.(turn);
      return deps.bots().map((bot) => ({ id: bot.id, name: bot.name, ...(bot.modelSelection?.instanceId ? { instanceId: bot.modelSelection.instanceId } : {}),
        ...(runsOn && bot.id === turn.botId && runsOn !== bot.modelSelection?.instanceId ? { runsOn } : {}) }));
    },
    engines: () => deps.instances().map((instance) => {
      const snapshot = deps.snapshot(instance.instanceId);
      return {
        id: instance.instanceId, name: instance.displayName || instance.driverKind,
        state: snapshot?.state ?? "unavailable",
        ...(snapshot?.reason ? { reason: snapshot.reason } : {}),
        ...(snapshot?.authenticated !== undefined ? { signedIn: snapshot.authenticated } : {}),
        ...(snapshot?.missing ? { missing: true } : {}), ...(snapshot?.installing ? { installing: true } : {}),
        ...(snapshot?.busy || !snapshot ? { busy: true } : {}),
        ...(deps.hint && (snapshot?.state !== "available" || snapshot.authenticated === false) ? { hint: deps.hint(instance.instanceId) } : {}),
      };
    }),
    latest: async () => {
      const found = await deps.latest();
      return found.latest ? { latest: found.latest, available: found.available, ...(found.command ? { command: found.command } : {}) } : null;
    },
    computers: () => [...deps.computers(turn)],
    places: () => [...deps.places()],
    disk: () => {
      try {
        const stats = statfsSync(deps.dataDir);
        return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
      } catch {
        return null;
      }
    },
    data: () => runDoctor({ dataDir: deps.dataDir, version: deps.version, mode: "command", fix: false,
      checks: defaultChecks().filter((check) => !SLOW_DATA_CHECKS.has(check.id)) }),
    dataAtStart: () => (doctorSummary()?.problems ?? []).filter((id) => SLOW_DATA_CHECKS.has(id)),
    contradictions: () => contradictions(deps.cfg()),
    defaultInstanceId: () => deps.cfg().defaultModelSelection?.instanceId,
  });

  return {
    about(topic?: string, settings: readonly string[] = []): string {
      const guide = deps.guide();
      const name = topic?.trim() ? routePage(guideRoutes(guide), topic) : null;
      let text: string | null = null;
      if (name && deps.docsDir) {
        try { text = readFileSync(join(deps.docsDir, name), "utf8").slice(0, PAGE_CHARS); } catch {}
      }
      return selfHelpAbout(deps.version, guide, selfHelpFeatureLines(deps.cfg()), { topic, settings, ...(name && text ? { page: { name, text } } : name ? { unshipped: name } : {}) });
    },
    async doctor(turn: Turn): Promise<string> {
      const viewer: Viewer = deps.owner(turn) ? { owner: true } : { owner: false, botId: turn.botId };
      return selfReportText(deps.version, await runSelfDoctor(facts(turn), viewer));
    },
  };
}
