/** A switch for whether one place may run commands on another, as the place keeping it said: `ready`, or why it can't be
 * read or set now. */
export interface CommandsBetween {
  from: import("./places-together.mjs").OwnPlaceKey;
  to: import("./places-together.mjs").OwnPlaceKey;
  on: boolean;
  state: "ready" | "asleep" | "outdated" | "refused" | "unreached";
}

export const COMMANDS_FRESH_MS: number;

export interface PlaceCommands {
  read(): Promise<CommandsBetween[]>;
  set(from: string, to: string, on: boolean): Promise<CommandsBetween[]>;
}

export function createPlaceCommands(deps: {
  fetch: typeof fetch;
  servers(): Array<{ key: string; environmentId: string; origin: string; up?(): boolean }>;
  cloudOf(environmentId: string): { on: boolean; cloud: string | null } | null;
  cloud(): { origin: string | null; asleep: boolean; signedOut?: boolean };
  awake(): Promise<boolean>;
  cloudId(): string | null;
  log?(line: string): void;
  now?(): number;
}): PlaceCommands;
