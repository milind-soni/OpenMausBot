export declare const RECONNECT: Readonly<{ baseMs: number; capMs: number; healthyMs: number; cantReachAfterMs: number; timeoutMs: number; refocusMs: number }>;

/** How a server saved by hand was installed, as its descriptor says, so the update command fits it. */
export type ServerInstall = "npx" | "global" | "docker" | "source" | "podman-service";
/** checking: the first look; connected; reconnecting / cantReach: a passing problem (cantReach after two minutes);
 * signedOut: it needs a new pairing code; insecure: a public http address, never contacted. */
export type ServerState = "checking" | "connected" | "reconnecting" | "cantReach" | "signedOut" | "insecure";
/** Why the last look at a server that can't be reached failed: `refused` (the computer answered, nothing listens on
 * that port), `timeout` or `noRoute` (nothing answered), `dns` (the name isn't known on this computer's networks),
 * `certificate`, `proxy` (a gateway in front answered for a stopped server), `notMausBot` (something else answers there),
 * `unreachable` (anything else). Only while `state` is reconnecting or cantReach. */
export type ServerReachCause = "refused" | "timeout" | "noRoute" | "dns" | "certificate" | "proxy" | "notMausBot" | "unreachable";
/** One saved server's row in Settings → Servers. `since`: when this state began (ms). `behind`: an older release than this app. */
/** `reach`: why it can't be used now, from what this computer's own check saw (place-reach.mjs). */
export interface ServerStatus { id: string; state: ServerState; since: number; version: string | null; behind: boolean; install: ServerInstall | null; cause?: ServerReachCause; reach?: import("./place-reach.mjs").PlaceReach }

export declare function reconnectDelay(attempt: number, random?: () => number): number;
export declare function versionBehind(server: string | null | undefined, app: string): boolean;
