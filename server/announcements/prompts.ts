// The remote switch for the app's upgrade prompts: announcements/prompts.json on main, kept like the announcement cards
// (remote-file.ts: a bundled copy, a disk cache, a download from main when a page asks and the copy is an hour old). It can
// only turn a prompt off: a name in `off` stops that prompt on every server at its pages' next ask (they ask hourly). It
// fails open: a server that can't fetch the file keeps the copy it has, and the bundled one has both prompts on. Operators
// stop them all with OMB_UPGRADE_PROMPTS=off, and OMB_DISABLE_ANNOUNCEMENTS=1 stops them with everything else these files show.
import { join } from "node:path";

import bundledJson from "../../announcements/prompts.json" with { type: "json" };
import { parsePromptsFlag, PROMPT_NAMES, PROMPTS_FILE, PROMPTS_URL, type PromptName, type PromptsFlag } from "../../shared/prompts-flag.ts";
import { DATA_DIR } from "../config.ts";
import { RemoteJsonFile, type RemoteFileOptions } from "./remote-file.ts";

export { parsePromptsFlag, PROMPT_NAMES, PROMPTS_FILE, PROMPTS_URL, type PromptName, type PromptsFlag };
export const PROMPTS_MAX_BYTES = 16 * 1024;
export const UPGRADE_PROMPTS_ENV = "OMB_UPGRADE_PROMPTS";
/** What a page is told: each prompt on unless something switched it off. */
export type PromptSwitches = { upgradeCards: boolean; cloudPopup: boolean };

const parsedBundle = parsePromptsFlag(bundledJson);
if (!parsedBundle.ok) throw new Error(`The bundled prompts file is invalid (${parsedBundle.error})`);
export const BUNDLED_PROMPTS_FLAG: PromptsFlag = parsedBundle.value;

export const promptsCachePath = (dataDir: string): string => join(dataDir, "providers", "announcements", "prompts.json");

export class PromptsFlagStore extends RemoteJsonFile<PromptsFlag> {
  private readonly env: NodeJS.ProcessEnv | undefined;

  constructor(options: RemoteFileOptions & { bundled?: PromptsFlag }) {
    super(options, {
      name: "prompts",
      url: PROMPTS_URL,
      cachePath: promptsCachePath(options.dataDir),
      bundled: options.bundled ?? BUNDLED_PROMPTS_FLAG,
      maxBytes: PROMPTS_MAX_BYTES,
      parse: (value) => parsePromptsFlag(value),
      updatedAt: (flag) => flag.updatedAt,
    });
    this.env = options.env;
  }

  /** A page's ask waits a moment for a copy past its hour too, so a prompt switched off on main stops at the page's next
   * ask rather than the one after. Where the file can't be fetched the copy here stands: bundled on, the prompts stay on. */
  override ready(firstWaitMs?: number): Promise<void> {
    return super.ready(firstWaitMs, true);
  }

  switches(): PromptSwitches {
    const stopped = this.disabled || (this.env ?? process.env)[UPGRADE_PROMPTS_ENV]?.trim().toLowerCase() === "off";
    const off = stopped ? PROMPT_NAMES : this.current().off;
    return { upgradeCards: !off.includes("upgrade-cards"), cloudPopup: !off.includes("cloud-popup") };
  }
}

let store: PromptsFlagStore | undefined;

export function promptsFlagStore(): PromptsFlagStore {
  return store ??= new PromptsFlagStore({ dataDir: DATA_DIR });
}
