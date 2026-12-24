type Store = { read(): unknown; write(value: unknown): void };

export interface OwnPlace {
  key: string;
  kind: "own-server" | "home-computer";
  name: string;
  environmentId: string;
  state: string;
  lastSeenAt: number | null;
  bots: any[];
  sections: string[];
  newBot: boolean;
  off?: true;
  home?: true;
}

export const PLACES_SEEN_FILE: string;
export const PLACES_EVERY_MS: number;
export const RECONNECTING_MS: number;
export function ownPlaceKey(environmentId: string): string;
export function parseSeen(value: unknown): { v: 1; pins: Record<string, string>; seen: Record<string, Record<string, unknown>> };
export function placesSeenFile(file: string, fs?: unknown): Store;

export function createOwnPlaces(deps: {
  environments(): any[];
  fetch: typeof fetch;
  local(route: string, init?: RequestInit): Promise<Response>;
  tunnels?(): Record<string, { state: string }> | null;
  mine?(): string | null;
  home?(): { id: string } | null;
  seen: Store;
  rows(body: unknown, key: string): { bots: any[]; sections: string[]; newBot: boolean };
  account(): string | null;
  switchedOn(): boolean;
  placeOff?(key: string): boolean;
  focused(): boolean;
  changed(): void;
  now?(): number;
  startQuietMs?: number;
  log?(line: string): void;
}): {
  on(): boolean;
  look(): void;
  again(): Promise<void>;
  places(): OwnPlace[] | null;
  place(key: string): { id: string; origin: string; name: string; environmentId: string; state: string } | null;
  row(key: string, botId: string): unknown;
  knows(key: string): boolean;
  switchedOff(): void;
  forget(): void;
  settled(): Promise<unknown>;
  close(): void;
};
