import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import { APP_LIMITS } from "../../shared/app.ts";
import { OwnedFile } from "../atomic.ts";

export interface PluginStateScope {
  userId: string;
  botId: string;
  pluginId: string;
}

export interface PluginStateStore {
  keys(scope: PluginStateScope): { ok: true; value: string[] } | { ok: false; status: number; error: string };
  get(scope: PluginStateScope, key: string): { ok: true; value: unknown } | { ok: false; status: number; error: string };
  set(scope: PluginStateScope, key: string, value: unknown): { ok: true } | { ok: false; status: number; error: string };
}

const fileSchema = z.object({
  version: z.literal(1),
  scopes: z.record(z.string(), z.record(z.string(), z.unknown())),
});

type ScopeMap = Record<string, Record<string, unknown>>;

function scopeKey(scope: PluginStateScope): string {
  return `${scope.userId}\0${scope.botId}\0${scope.pluginId}`;
}

export function openPluginStateStore(path = ":memory:"): PluginStateStore {
  const memoryOnly = path === ":memory:";
  const file = memoryOnly ? null : new OwnedFile(path, { mode: 0o600 });
  const scopes: ScopeMap = {};

  if (file) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (existsSync(path)) {
      try {
        const raw = readFileSync(path, "utf8");
        const parsed = fileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          Object.assign(scopes, parsed.data.scopes);
          file.loaded(raw);
        }
      } catch {}
    }
  }

  function persist(nextScopes: ScopeMap): void {
    if (file) {
      file.write(`${JSON.stringify({ version: 1, scopes: nextScopes }, null, 2)}\n`);
    }
    for (const key of Object.keys(scopes)) delete scopes[key];
    Object.assign(scopes, nextScopes);
  }

  return {
    keys(scope) {
      const bucket = scopes[scopeKey(scope)];
      return { ok: true, value: bucket ? Object.keys(bucket) : [] };
    },

    get(scope, key) {
      if (typeof key !== "string" || key.length === 0 || key.length > APP_LIMITS.pageStateKeyChars) {
        return {
          ok: false,
          status: 400,
          error: `A state key is text of 1 to ${APP_LIMITS.pageStateKeyChars} characters.`,
        };
      }
      const bucket = scopes[scopeKey(scope)];
      return { ok: true, value: bucket?.[key] };
    },

    set(scope, key, value) {
      if (typeof key !== "string" || key.length === 0 || key.length > APP_LIMITS.pageStateKeyChars) {
        return {
          ok: false,
          status: 400,
          error: `A state key is text of 1 to ${APP_LIMITS.pageStateKeyChars} characters.`,
        };
      }

      const id = scopeKey(scope);
      const nextBucket = { ...scopes[id] };

      if (value === undefined) {
        delete nextBucket[key];
      } else {
        let encoded: string;
        try {
          encoded = JSON.stringify(value);
        } catch {
          return { ok: false, status: 400, error: "State value must be JSON-serializable." };
        }
        if (encoded === undefined) {
          delete nextBucket[key];
        } else {
          if (Buffer.byteLength(encoded) > APP_LIMITS.pageStateValueBytes) {
            return {
              ok: false,
              status: 400,
              error: `State value exceeds ${APP_LIMITS.pageStateValueBytes} bytes.`,
            };
          }
          nextBucket[key] = JSON.parse(encoded) as unknown;
        }
      }

      const keyCount = Object.keys(nextBucket).length;
      if (keyCount > APP_LIMITS.pageStateKeys) {
        return {
          ok: false,
          status: 400,
          error: `A plugin can store at most ${APP_LIMITS.pageStateKeys} keys per bot.`,
        };
      }

      if (Buffer.byteLength(JSON.stringify(nextBucket)) > APP_LIMITS.pageStateBytes) {
        return {
          ok: false,
          status: 400,
          error: `Plugin state exceeds ${APP_LIMITS.pageStateBytes} bytes.`,
        };
      }

      const nextScopes: ScopeMap = { ...scopes };
      if (keyCount === 0) {
        delete nextScopes[id];
      } else {
        nextScopes[id] = nextBucket;
      }

      persist(nextScopes);
      return { ok: true };
    },
  };
}
