export function stayedProfile(value: unknown): string | null;
export function holdsMovedBots(deps: { dataDir: string; id: string; fs?: typeof import("node:fs") }): boolean;
export function movedBotsProfile(deps: { dataDir: string; running?: string | null; fs?: typeof import("node:fs") }): string | null;
