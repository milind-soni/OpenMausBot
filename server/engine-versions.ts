// The engine versions this release was tested with, for the copies the app installs itself (npm into tools/npm, the
// vendors' own builds into tools/standalone, Antigravity's runtime into tools/antigravity-acp). Settings' Install gives
// these versions and the updater moves older copies up to them, never past them. Each npm version below was installed
// on 2026-11-07 into a staging prefix, moved into place, and answered `--version` (and, for an ACP engine, `initialize`)
// from there, GitHub Copilot's on 2026-12-25 and Devin's own build on 2026-12-28; OpenCode 1.19.4 sessions, sign-ins and settings were opened by 2.2.5 the
// same day as the rest.
import { ANTIGRAVITY_RELEASE_VERSION } from "./drivers/antigravity-release.ts";
import { DEVIN_STANDALONE } from "./drivers/acp/devin-release.ts";
import { OPENCODE_STANDALONE } from "./drivers/acp/opencode-release.ts";

/** Claude Code follows its vendor's newest release, as its own updater does. */
export const LATEST = "latest";

export interface EngineVersionPin {
  /** The version Install gives and the updater moves to, or LATEST. */
  target: string;
  /** The oldest version this release's driver is known to work with; the target when no older one was checked. A copy
   * below it is retried sooner after a failed update. */
  minimum: string;
  /** The arguments that start the engine's ACP server: a new copy must answer `initialize` there before it replaces one. */
  acp?: readonly string[];
  /** The driver runs no copy older than `minimum`: its update then waits for no turn, and does not wait after a start. */
  refusesOlder?: true;
  /** npm packages earlier releases installed this engine as, into the app's npm folder; the app's own build replaces them. */
  formerNpm?: readonly string[];
}

export const ENGINE_VERSIONS: Readonly<Record<string, EngineVersionPin>> = {
  claudeAgent: { target: LATEST, minimum: "2.1.267" },
  codex: { target: "0.167.0", minimum: "0.146.0" },
  geminiAgent: { target: "0.67.0", minimum: "0.67.0", acp: ["--acp"] },
  kimiAgent: { target: "2.5.2", minimum: "2.4.1", acp: ["acp"] },
  clineAgent: { target: "3.0.74", minimum: "3.0.70", acp: ["--acp", "--auto-approve", "false"] },
  copilotAgent: { target: "1.0.129", minimum: "1.0.113", acp: ["--acp", "--stdio"], refusesOlder: true },
  commandCodeAgent: { target: "1.96.2", minimum: "1.88.4", acp: ["acp"] },
  minimaxCodeAgent: { target: "0.8.2", minimum: "0.8.2", acp: ["acp"] },
  qoderAgent: { target: "1.1.107", minimum: "1.1.107", acp: ["--acp"] },
  piAgent: { target: "1.5.0", minimum: "1.5.0" },
  ompAgent: { target: "18.13.1", minimum: "18.13.1", acp: ["acp"] },
  mistralVibeAgent: { target: "3.1.2", minimum: "3.1.1" },
  deepseekAgent: { target: "0.2.2-rc.1", minimum: "0.2.1-rc.2", acp: ["--profile", "acp"] },
  opencodeGo: { target: OPENCODE_STANDALONE.version, minimum: "1.19.4", acp: ["acp"], formerNpm: ["opencode-ai"] },
  devinAgent: { target: DEVIN_STANDALONE.version, minimum: "3000.12.57", acp: ["acp"] },
  antigravityAgent: { target: ANTIGRAVITY_RELEASE_VERSION, minimum: ANTIGRAVITY_RELEASE_VERSION },
};

/** For every look at an installed CLI's version: GitHub Copilot's program answers as a newer copy it downloaded for itself
 * unless told not to, while the copy at its path is the one that gets run and updated (CLI 1.0.129). */
export const INSTALLED_COPY_ENV = { COPILOT_AUTO_UPDATE: "false" } as const;

/** The exact npm version Install asks for; undefined follows npm's `latest` tag. */
export function pinnedNpmVersion(driverKind: string): string | undefined {
  const target = ENGINE_VERSIONS[driverKind]?.target;
  return target && target !== LATEST ? target : undefined;
}
