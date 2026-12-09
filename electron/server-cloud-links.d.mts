export const MESH_RETRY_MS: number;
export const MESH_OUTDATED_MS: number;
export const MESH_UNREACHED_MS: number;
export const MESH_FORGET_MS: number;

/** A server this computer's own link to holds and asks now. `up()`: its SSH tunnel is up, or it has none. */
export interface ServerToLink { key: string; environmentId: string; origin: string; name: string; up?(): boolean }

export interface ServerCloudLinks {
  reconcile(input: {
    on: boolean | null;
    servers: ServerToLink[];
    linkedBefore?: ServerToLink[];
    mine: { origin: string | null; account: string | null; asleep: boolean; signedOut?: boolean };
    cloudName: string;
    heardAt: number | null;
    awake(after?: number): Promise<number | null>;
    justOn?: boolean;
  }): Promise<void>;
  brokered(): string[];
  status(id: string): ServerCloudStatus | null;
  said(): string;
}

/** A server's link to My Cloud as it said last, and why main's last try did not link it. */
export interface ServerCloudStatus { on: boolean; online: boolean; asleep: boolean; needsPairing: boolean; cloud: string | null; why?: string }

export function createServerCloudLinks(deps: { fetch: typeof fetch; file?: { read(): unknown; write(value: unknown): void } | null; log?(line: string): void; now?(): number }): ServerCloudLinks;
