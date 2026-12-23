import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import type { Scope } from "./sessions.ts";

export const ROLE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BOT_ID_PATTERN = /^[\w-]{1,128}$/;
const MCP_NAME_PATTERN = /^[\w.-]{1,128}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isValidRoleName(name: string): boolean {
  return ROLE_NAME_PATTERN.test(name) && !RESERVED_KEYS.has(name);
}

export function isRestrictedRole(role?: string): boolean {
  return Boolean(role && role !== ADMIN_ROLE_NAME);
}

export function narrowRole(a?: string, b?: string): { ok: true; role?: string } | { ok: false; error: string } {
  const ra = isRestrictedRole(a) ? a : undefined;
  const rb = isRestrictedRole(b) ? b : undefined;
  if (!ra) return rb ? { ok: true, role: rb } : { ok: true };
  if (!rb || ra === rb) return { ok: true, role: ra };
  return { ok: false, error: `conflicting roles: "${ra}" vs "${rb}"` };
}

const botListSchema = z.union([
  z.literal("*"),
  z.array(z.string().regex(BOT_ID_PATTERN)).max(200),
]);
const mcpListSchema = z.union([
  z.literal("*"),
  z.array(z.string().regex(MCP_NAME_PATTERN)).max(200),
]);

export const botRoleOverrideSchema = z.object({
  allowedPeerIds: botListSchema.optional(),
  mcpServers: mcpListSchema.optional(),
}).strict();

const botOverrideKeySchema = z.string()
  .regex(BOT_ID_PATTERN)
  .refine((key) => !RESERVED_KEYS.has(key), "reserved key is not allowed in botOverrides");

// Zod's z.record silently skips own "__proto__" keys from JSON.parse, so inspect own keys before piping.
const botOverridesSchema = z.unknown().superRefine((val, ctx) => {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    for (const key of Object.keys(val)) {
      if (RESERVED_KEYS.has(key)) {
        ctx.addIssue({ code: "custom", message: `reserved key "${key}" is not allowed in botOverrides` });
      }
    }
  }
}).pipe(z.record(botOverrideKeySchema, botRoleOverrideSchema));

export const roleDefinitionSchema = z.object({
  description: z.string().max(300).optional(),
  scopes: z.array(z.enum(["admin", "client"])).min(1),
  allowedBotIds: botListSchema,
  allowedPeerIds: botListSchema,
  mcpServers: mcpListSchema,
  botOverrides: botOverridesSchema.optional(),
}).strict();

const storedRoleDefinitionSchema = z.object({
  description: z.string().max(300).optional(),
  scopes: z.array(z.enum(["admin", "client"])).min(1),
  allowedBotIds: botListSchema,
  allowedPeerIds: botListSchema,
  mcpServers: mcpListSchema,
  botOverrides: z.record(z.string().regex(BOT_ID_PATTERN), botRoleOverrideSchema).optional(),
}).strict();

const rolesFileSchema = z.object({
  version: z.literal(1),
  roles: z.record(z.string().regex(ROLE_NAME_PATTERN), storedRoleDefinitionSchema),
});

export type BotRoleOverride = z.infer<typeof botRoleOverrideSchema>;
export type RoleDefinition = z.infer<typeof roleDefinitionSchema>;

export const ADMIN_ROLE_NAME = "admin";
export const DEFAULT_ADMIN_ROLE: RoleDefinition = {
  description: "Full access to all bots, all teammates, and all MCP servers",
  scopes: ["admin", "client"],
  allowedBotIds: "*",
  allowedPeerIds: "*",
  mcpServers: "*",
};

export interface RoleStoreOptions {
  file: string;
  seedRoles?: Record<string, RoleDefinition>;
}

const dedup = (v: "*" | readonly string[]): "*" | string[] => (v === "*" ? "*" : [...new Set(v)]);

function normalizeNonAdminRole(def: RoleDefinition): RoleDefinition {
  const scopes: Scope[] = def.scopes.includes("admin") ? ["client"] : [...new Set(def.scopes)];
  return {
    ...(def.description !== undefined ? { description: def.description } : {}),
    scopes,
    allowedBotIds: dedup(def.allowedBotIds),
    allowedPeerIds: dedup(def.allowedPeerIds),
    mcpServers: dedup(def.mcpServers),
    ...(def.botOverrides ? {
      botOverrides: Object.fromEntries(
        Object.entries(def.botOverrides)
          .filter(([botId]) => !RESERVED_KEYS.has(botId))
          .map(([botId, ov]) => [botId, {
            ...(ov.allowedPeerIds !== undefined ? { allowedPeerIds: dedup(ov.allowedPeerIds) } : {}),
            ...(ov.mcpServers !== undefined ? { mcpServers: dedup(ov.mcpServers) } : {}),
          }]),
      ),
    } : {}),
  };
}

function sanitizeRoleMap(rawRoles?: Record<string, RoleDefinition>): Record<string, RoleDefinition> {
  const loadedAdmin = rawRoles && Object.hasOwn(rawRoles, ADMIN_ROLE_NAME) ? rawRoles[ADMIN_ROLE_NAME] : undefined;
  const result: Record<string, RoleDefinition> = {
    [ADMIN_ROLE_NAME]: {
      ...structuredClone(DEFAULT_ADMIN_ROLE),
      ...(loadedAdmin?.description !== undefined ? { description: loadedAdmin.description } : {}),
    },
  };
  if (!rawRoles) return result;
  for (const [name, def] of Object.entries(rawRoles)) {
    if (name === ADMIN_ROLE_NAME || !isValidRoleName(name)) continue;
    result[name] = normalizeNonAdminRole(def);
  }
  return result;
}

/** Fail-closed RBAC policy store backed by <dataDir>/roles.json. */
export class RoleStore {
  private readonly file: string;
  private roles: Record<string, RoleDefinition> = {};
  private readonly listeners = new Set<() => void>();

  constructor(options: RoleStoreOptions) {
    this.file = options.file;
    this.load(options.seedRoles);
  }

  private load(seedRoles?: Record<string, RoleDefinition>): void {
    if (!existsSync(this.file)) {
      const initial = sanitizeRoleMap(seedRoles ? structuredClone(seedRoles) : undefined);
      this.persist(initial);
      this.roles = initial;
      return;
    }
    try {
      const parsed = rolesFileSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8")));
      if (parsed.success) {
        this.roles = sanitizeRoleMap(parsed.data.roles);
        return;
      }
      const detail = parsed.error.issues[0]?.message ?? "invalid roles file schema";
      console.error(`RoleStore: failed to validate ${this.file} (${detail}); failing closed to built-in admin role without overwriting file`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`RoleStore: failed to load ${this.file} (${detail}); failing closed to built-in admin role without overwriting file`);
    }
    this.roles = { [ADMIN_ROLE_NAME]: structuredClone(DEFAULT_ADMIN_ROLE) };
  }

  private persist(snapshot: Record<string, RoleDefinition>): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, `${JSON.stringify({ version: 1, roles: snapshot }, null, 2)}\n`, { mode: 0o600 });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private lookup(name: string | undefined): RoleDefinition | null {
    if (!name || !isValidRoleName(name)) return null;
    return Object.hasOwn(this.roles, name) ? this.roles[name]! : null;
  }

  list(): Record<string, RoleDefinition> {
    return structuredClone(this.roles);
  }

  get(name: string | undefined): RoleDefinition | null {
    const role = this.lookup(name);
    return role ? structuredClone(role) : null;
  }

  has(name: string): boolean {
    return isValidRoleName(name) && Object.hasOwn(this.roles, name);
  }

  /** Effective scopes for a pairing code bound to `name` (non-admin roles never receive "admin"). */
  scopesFor(name: string): Scope[] | null {
    const role = this.lookup(name);
    if (!role) return null;
    if (name !== ADMIN_ROLE_NAME && role.scopes.includes("admin")) return ["client"];
    return [...new Set(role.scopes)];
  }

  /** Allowed visible bot IDs for UI/API/SSE: "*" means unrestricted, [] means fail-closed (no bots). */
  visibleBots(name: string | undefined): "*" | readonly string[] {
    if (!name) return "*";
    const role = this.lookup(name);
    if (!role) return [];
    return role.allowedBotIds;
  }

  /** Whether `fromBotId` may discover or delegate to `targetBotId` under `roleName` (hub-and-spoke).
   *  1. Per-bot `botOverrides[fromBotId].allowedPeerIds` takes precedence when defined.
   *  2. Entry bots (`allowedBotIds`) may reach `allowedPeerIds` and sibling explicit entry bots.
   *  3. Delegated peers (`allowedPeerIds`) may return to entry bots (`allowedBotIds`), never lateral peer-to-peer. */
  allowsPeer(roleName: string | undefined, fromBotId: string, targetBotId: string): boolean {
    if (!roleName) return true;
    const role = this.lookup(roleName);
    if (!role) return false;
    if (role.botOverrides && Object.hasOwn(role.botOverrides, fromBotId)) {
      const override = role.botOverrides[fromBotId]!.allowedPeerIds;
      if (override !== undefined) {
        return override === "*" || override.includes(targetBotId);
      }
    }
    const isEntryBot = role.allowedBotIds === "*" || role.allowedBotIds.includes(fromBotId);
    const isDelegatedPeer = role.allowedPeerIds === "*" || role.allowedPeerIds.includes(fromBotId);
    if (isEntryBot) {
      if (role.allowedPeerIds === "*" || role.allowedPeerIds.includes(targetBotId)) return true;
      if (Array.isArray(role.allowedBotIds) && role.allowedBotIds.includes(targetBotId)) return true;
    }
    if (isDelegatedPeer) {
      if (role.allowedBotIds === "*" || role.allowedBotIds.includes(targetBotId)) return true;
    }
    return false;
  }

  /** Filter mounted custom MCP servers for `botId` under `roleName` (intersects; never widens). */
  filterMcp<T extends Record<string, unknown>>(roleName: string | undefined, botId: string, servers: T): T {
    if (!roleName) return servers;
    const role = this.lookup(roleName);
    if (!role) return {} as T;
    const override = role.botOverrides && Object.hasOwn(role.botOverrides, botId)
      ? role.botOverrides[botId]!.mcpServers
      : undefined;
    const policy = override !== undefined ? override : role.mcpServers;
    if (policy === "*") return servers;
    const allowed = new Set(policy);
    return Object.fromEntries(Object.entries(servers).filter(([name]) => allowed.has(name))) as T;
  }

  upsert(name: string, raw: unknown): { ok: true; role: RoleDefinition } | { ok: false; error: string } {
    if (!isValidRoleName(name)) {
      return { ok: false, error: "role name must match ^[a-z0-9][a-z0-9_-]{0,63}$ and not be a reserved key" };
    }
    const parsed = roleDefinitionSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? "invalid role definition" };
    }
    const def = parsed.data;
    if (name === ADMIN_ROLE_NAME) {
      if (!def.scopes.includes("admin")) {
        return { ok: false, error: 'the "admin" role must keep "admin" scope' };
      }
      if (def.allowedBotIds !== "*") {
        return { ok: false, error: 'the built-in "admin" role must keep allowedBotIds: "*"' };
      }
      if (def.allowedPeerIds !== "*") {
        return { ok: false, error: 'the built-in "admin" role must keep allowedPeerIds: "*"' };
      }
      if (def.mcpServers !== "*") {
        return { ok: false, error: 'the built-in "admin" role must keep mcpServers: "*"' };
      }
      if (def.botOverrides && Object.keys(def.botOverrides).length > 0) {
        return { ok: false, error: 'the built-in "admin" role cannot set botOverrides' };
      }
      const normalized: RoleDefinition = {
        ...structuredClone(DEFAULT_ADMIN_ROLE),
        ...(def.description !== undefined ? { description: def.description } : {}),
      };
      const nextRoles: Record<string, RoleDefinition> = { ...this.roles, [ADMIN_ROLE_NAME]: normalized };
      this.persist(nextRoles);
      this.roles = nextRoles;
      this.emit();
      return { ok: true, role: structuredClone(normalized) };
    }
    if (def.scopes.includes("admin")) {
      return { ok: false, error: 'only the "admin" role may hold "admin" scope' };
    }
    const normalized = normalizeNonAdminRole(def);
    const nextRoles: Record<string, RoleDefinition> = { ...this.roles, [name]: normalized };
    this.persist(nextRoles);
    this.roles = nextRoles;
    this.emit();
    return { ok: true, role: structuredClone(normalized) };
  }

  remove(name: string): { ok: true } | { ok: false; status: 400 | 404; error: string } {
    if (name === ADMIN_ROLE_NAME) return { ok: false, status: 400, error: 'cannot delete the built-in "admin" role' };
    if (!isValidRoleName(name)) {
      return { ok: false, status: 400, error: "role name must match ^[a-z0-9][a-z0-9_-]{0,63}$ and not be a reserved key" };
    }
    if (!Object.hasOwn(this.roles, name)) return { ok: false, status: 404, error: `no such role: ${name}` };
    const nextRoles: Record<string, RoleDefinition> = { ...this.roles };
    delete nextRoles[name];
    this.persist(nextRoles);
    this.roles = nextRoles;
    this.emit();
    return { ok: true };
  }
}
