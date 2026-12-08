export const RETRY_MS: number;
export const OUTDATED_RETRY_MS: number;
export const ADMIN_EVERY_MS: number;
export const FRESH_AWAKE_MS: number;

/** A server of the person's own as the one list gives it (own-places.mjs `places` and `place`). */
export interface OwnServerPlaces {
  places(): Array<{ key: string; kind: string; name: string; environmentId: string; state: string; off?: boolean; home?: boolean }> | null;
  place(key: string): { id: string; origin: string; name: string; environmentId: string; state: string } | null;
}

export interface BotLinkMainDeps {
  wanted(): boolean;
  pref?: { read(): unknown } | null;
  switchedOff?: (() => boolean) | null;
  chosen?: (() => boolean | null) | null;
  powerChecked?: (() => Promise<boolean>) | null;
  napped?(): void;
  proved?(): void;
  quietMs?: number;
  localRequest(route: string, init?: RequestInit): Promise<Response>;
  fetch: typeof fetch;
  cloud(): { origin: string | null; account: string | null; asleep: boolean; since?: string | number | null; signedOut?: boolean };
  cloudName(): string;
  changed?(): void;
  log?(line: string): void;
  watchMs?: number;
  now?(): number;
  /** What own-server-links.mjs reads to link each server of the person's own. */
  servers?: {
    own(): OwnServerPlaces | null;
    environments(): Array<{ id: string; origin?: string; name?: string; kind?: string; ssh?: unknown }>;
    tunnels?(): Record<string, { state: string }> | null;
    lentAs?(entryId: string): string | null;
    /** Where main keeps which servers it had link My Cloud (server-cloud-links.mjs). */
    cloudLinks?: { read(): unknown; write(value: unknown): void } | null;
  } | null;
}

export interface BotLinkMain {
  look(): Promise<void>;
  serverChanged(): Promise<void>;
  tunnels(view: Record<string, { state: string }> | null): void;
  placeLink(key: string, environmentId: string | null): import("./places-together.mjs").PlaceLink | null;
  commands(): import("./place-commands.mjs").PlaceCommands | null;
  address(home: string, botId: string): string | null;
  close(): void;
}

export function createBotLinkMain(deps: BotLinkMainDeps): BotLinkMain;
