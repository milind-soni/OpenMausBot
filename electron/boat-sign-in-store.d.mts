export const BOAT_SIGN_IN_CREDENTIAL: "boatSignIn";
export const BOAT_SIGN_IN_ENV: "OMB_BOAT_SIGN_IN";
export function boatSignInEnv(credentials: Record<string, unknown> | null | undefined, packaged: boolean): Record<string, string>;
export function decodeBoatSignInStoreRequest(rawMessage: unknown): { requestId: string; op: "read" } | { requestId: string; op: "write"; value: string | null } | null;
export function createBoatSignInStore(options: {
  packaged: boolean;
  read: () => Record<string, unknown>;
  update: (derive: (credentials: Record<string, unknown>) => Record<string, unknown>) => Promise<unknown>;
  log: (line: string) => void;
}): { receive(proc: { postMessage(message: unknown): void }, rawMessage: unknown): boolean };
