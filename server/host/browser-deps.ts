// What the bots' browser host (browser.ts) is built from.
import type { Audience } from "../audience.ts";
import type { ChromeLender } from "../browser/lent-chrome.ts";
import type { LauncherBox } from "../browser/chrome/wrapper.ts";
import type { EgressSetup } from "../browser/egress/registry.ts";
import type { CloudLendingRefusal } from "../cloud-lending.ts";
import type { AppConfig } from "../config.ts";
import type { ChromeRoute } from "../device-links.ts";
import type { EngineBrowsers } from "../engine-memory.ts";
import type { Store } from "../store.ts";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";
import type { MausBotBrowser } from "./browser-mausbot.ts";

export interface BrowserHostDeps {
  cfg: AppConfig;
  /** Current application language for every built-in browser launch. */
  language?(): string | undefined;
  /** The store is built after this host, so it is read when used. */
  store(): Pick<Store, "bots" | "bot" | "botByThread">;
  turnResources: Pick<TurnResources, "free" | "holder" | "onClaim">;
  activeInternalGenerationByThread: ReadonlyMap<string, string>;
  mintInternalCapability(capability: {
    botId: string; threadId: string; generation: string; browserSession: string; kind: "browser";
    depth: number; skillAuthoring: boolean; createdBots: number; openedThreads: number;
  }): string;
  DESKTOP_MANAGED: boolean;
  CLOUD_HOME: unknown;
  /** A shared company workspace: the server's network is the operator's, so the stored local-sites switch and allow-list are ignored. */
  HOSTED_WORKSPACE?: boolean;
  PORT(): number;
  /** A Cloud home's way out through the person's own lent computer; receives the browser session's active turn when held so multi-computer routing prefers the typing machine. */
  device?: (session: string, turn?: TurnOwner) => ReturnType<NonNullable<EgressSetup["device"]>>;
  /** Why a turn may not use the person's lent computer (cloud-lending.ts plus the memory check), or null when it may.
   * Without it, no browser a turn holds may. */
  lendRefusal?(turn: TurnOwner): CloudLendingRefusal | "memory-changed" | "memory-changed-here" | null;
  /** My Cloud's way to the person's own Chrome on the computer that lends it, and which computer that is. */
  lentChrome?: { route(turn?: TurnOwner): ChromeRoute | null; lender(turn?: TurnOwner): ChromeLender | null };
  /** The person's own Chrome through MausBot, where this place lends it (browser-mausbot.ts). */
  mausbot?: MausBotBrowser;
  /** The engine memory guard, told which browsers each thread's turn starts or holds. */
  /** `selfHosted`: turns wait for room on this server, under its pids limit, and so do its bots' browsers. */
  engineMemory?: { useBrowsers(browsers: EngineBrowsers): void; selfHosted?(): boolean; roomFactor?(): number; reclaimIdle?(): Promise<boolean>; memoryShort?(times?: number): boolean; stopForBrowser?(threadId: string): boolean };
  /** Whose browser a conversation's turns use on a Team Cloud: the member's, the group chat's or the team's. Every
   * browser is the bot's own without it. */
  audienceOf?(threadId: string): Audience;
  /** The box every Chrome of the bots' browsers runs in (a Team Cloud's), or none. */
  browserBox?(seccompFd: number, ro: readonly string[]): LauncherBox | null;
  /** How many agent-browser browsers run at once; sized by this server's limits without it. */
  browsersAtOnce?(): number;
  /** A personal Cloud only: a bot's browser opens in the Cloud's browser sandbox (server/cloud-browser), the home's
   * otherwise. `used`: the cloud computers' idle path, which times the sandbox too. */
  cloudBrowser?: { used(owner: string, windowMs: number): void; folder?(botId: string): string | null };
}
