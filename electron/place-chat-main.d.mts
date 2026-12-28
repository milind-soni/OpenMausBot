/** How a session main opens for a bot in place is named in that place's list of signed-in devices. */
export const PLACE_CHAT_LABEL: string;
export const OPEN_WAIT_MS: number;
export const PLACE_SESSIONS_FILE: string;
export function placeSessionsFile(file: string): { read(): unknown; write(value: unknown): void };

/** A server of the person's own as main lists it (own-places.mjs `place`). */
export interface ListedServer { id: string; origin: string; name: string; environmentId: string; state: string }

/** Main's sessions for bots open in place: My Cloud's, and one per server of the person's own, by its place's key. */
export interface PlaceChatMain {
  ensure(options?: { fresh?: boolean; place?: string }): Promise<{ ok: boolean }>;
  openBot(bot: string, place?: string): boolean;
  /** Lets one place's session go; with no place, every one. */
  close(place?: string): Promise<void>;
  /** Drops each server's session whose place is no longer what it was made at, then sends any sign-out still owed. */
  reconcile(): Promise<void>;
  /** This window's sign-in at that place may have ended: its session goes if it has. */
  recheck(place: string): Promise<void>;
  open(place?: string): boolean;
}

export function createPlaceChatMain(deps: {
  cloud(): { origin: string | null; account: string | null; asleep: boolean };
  grant(): Promise<{ origin: string; code: string }>;
  wake(): Promise<unknown>;
  server(): { postMessage(message: unknown): void } | null | undefined;
  fetch: typeof fetch;
  servers?: { place(key: string): ListedServer | null; tunnel(id: string): string | null } | null;
  made?: { read(): unknown; write(value: unknown): void } | null;
  signIns?: ((changed: (domain: string) => void) => unknown) | null;
  later?: typeof setTimeout;
  cancelLater?: typeof clearTimeout;
  log?(line: string): void;
  now?(): number;
  delay?(ms: number): Promise<void>;
}): PlaceChatMain;
