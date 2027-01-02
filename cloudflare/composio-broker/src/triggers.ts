import { z } from "zod";

import {
  ACCOUNT_ID,
  actingUser,
  composioRequest,
  eventLimits,
  followHash,
  json,
  listConnectedAccounts,
  readJsonBody,
  upstreamError,
  upstreamMessage,
  utcDay,
  type EventInstallation,
} from "./common";

export const TRIGGER_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const TRIGGER_SLUG = /^[A-Za-z0-9_]{1,128}$/;
const TOOLKIT_SLUG = /^[a-z0-9_][a-z0-9_-]{0,80}$/;
/** Keeps one catalog request under the free plan's 50 subrequests. */
const MAX_TYPE_TOOLKITS = 10;
const MAX_TYPE_PAGES = 4;
const MAX_INSTANCE_PAGES = 10;
const TYPE_CACHE_MS = 60 * 60_000;
const TYPE_CACHE_LIMIT = 500;
/** Room for a full list of followed conversations, however its characters are escaped. */
const MAX_FOLLOW_BODY = 256 * 1024;

const triggerTypeSchema = z.object({
  slug: z.string().regex(TRIGGER_SLUG),
  name: z.string().nullish(),
  description: z.string().nullish(),
  instructions: z.string().nullish(),
  type: z.string().nullish(),
  toolkit: z.object({ slug: z.string().nullish() }).nullish(),
  config: z.record(z.string(), z.unknown()).nullish(),
  payload: z.record(z.string(), z.unknown()).nullish(),
  version: z.string().nullish(),
  requires_webhook_endpoint_setup: z.boolean().nullish(),
});
const triggerTypePageSchema = z.object({
  items: z.array(z.unknown()),
  next_cursor: z.string().nullish(),
});
const upsertResponseSchema = z.object({ trigger_id: z.string().regex(TRIGGER_ID) });
const remoteInstanceSchema = z.object({
  id: z.string().regex(TRIGGER_ID),
  trigger_name: z.string().nullish(),
  connected_account_id: z.string().nullish(),
  user_id: z.string().nullish(),
  trigger_config: z.record(z.string(), z.unknown()).nullish(),
  disabled_at: z.union([z.string(), z.number()]).nullish(),
});
type RemoteInstance = z.infer<typeof remoteInstanceSchema>;
const remoteInstancePageSchema = z.object({
  items: z.array(z.unknown()),
  next_cursor: z.string().nullish(),
});
const MAX_FOLLOWED = 200;
const conversationsSchema = z.array(z.string().min(1).max(200)).max(MAX_FOLLOWED);
const followSchema = z.object({ conversations: conversationsSchema.nullable() }).strict();
const createSchema = z.object({
  slug: z.string().regex(TRIGGER_SLUG),
  connectedAccountId: z.string().regex(ACCOUNT_ID),
  config: z.record(z.string(), z.unknown()).default({}),
  conversations: conversationsSchema.optional(),
}).strict();
const updateSchema = z.object({ enabled: z.boolean() }).strict();

export interface TriggerType {
  slug: string;
  toolkit: string;
  name: string;
  description: string;
  instructions?: string;
  /** Composio's delivery: "webhook" is near-instant, "poll" checks on Composio's interval. */
  type?: string;
  config: Record<string, unknown>;
  payload: Record<string, unknown>;
  version?: string;
}

interface BindingRow {
  composio_trigger_id: string;
  toolkit: string;
  trigger_slug: string;
  connected_account_id: string;
  created_at: number;
  disabled_at: number | null;
}

type RemoteResult = "done" | "missing" | { error: string };

/** A known event type the shared subscription can never fire: it needs the project's own webhook endpoint first. */
const NEEDS_SETUP = "needs_setup";
type TypeLookup = TriggerType | typeof NEEDS_SETUP | null;

/** A type the catalog dropped, and why, so a person can hear which instead of an empty list. */
export interface SkippedType {
  slug: string;
  reason: "needs_webhook_endpoint_setup" | "invalid_schema" | "no_toolkit";
}

/** The catalog is the same for every installation. Cache API calls do nothing on a workers.dev host, so each
 *  isolate keeps its own copy. */
const typeCache = new Map<string, { value: unknown; expiresAt: number }>();

function cachedType<T>(key: string): T | undefined {
  const entry = typeCache.get(key);
  if (entry && Date.now() < entry.expiresAt) return entry.value as T;
  typeCache.delete(key);
  return undefined;
}

function rememberType(key: string, value: unknown) {
  typeCache.delete(key);
  typeCache.set(key, { value, expiresAt: Date.now() + TYPE_CACHE_MS });
  for (const oldest of typeCache.keys()) {
    if (typeCache.size <= TYPE_CACHE_LIMIT) break;
    typeCache.delete(oldest);
  }
}

export function forgetTriggerTypes() {
  typeCache.clear();
}

/** Why the catalog cannot offer a type, or "usable". A poll trigger is delivered by Composio's own polling, so a
 *  toolkit-wide "needs a webhook endpoint" flag does not apply to it: Gmail's new-message poll trigger stays usable. */
function typeProblem(item: unknown): "needs_webhook_endpoint_setup" | "invalid_schema" | "no_toolkit" | null {
  const parsed = triggerTypeSchema.safeParse(item);
  if (!parsed.success) return "invalid_schema";
  const type = parsed.data;
  if (!type.toolkit?.slug?.toLowerCase()) return "no_toolkit";
  if (type.requires_webhook_endpoint_setup === true && (type.type ?? "").toLowerCase() !== "poll") return "needs_webhook_endpoint_setup";
  return null;
}

function usableType(item: unknown): TriggerType | null {
  if (typeProblem(item) !== null) return null;
  const type = triggerTypeSchema.parse(item);
  const toolkit = type.toolkit!.slug!.toLowerCase();
  return {
    slug: type.slug.toUpperCase(),
    toolkit,
    name: type.name ?? type.slug,
    description: type.description ?? "",
    ...(type.instructions ? { instructions: type.instructions } : {}),
    ...(type.type ? { type: type.type } : {}),
    config: type.config ?? {},
    payload: type.payload ?? {},
    ...(type.version ? { version: type.version } : {}),
  };
}

async function typesForToolkit(env: Env, toolkit: string): Promise<{ types: TriggerType[]; skipped: SkippedType[] }> {
  const key = `toolkit:${toolkit}`;
  const hit = cachedType<{ types: TriggerType[]; skipped: SkippedType[] }>(key);
  if (hit) return hit;
  const types: TriggerType[] = [];
  const skipped: SkippedType[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TYPE_PAGES; page += 1) {
    const params = new URLSearchParams({ toolkit_slugs: toolkit, limit: "50", toolkit_versions: "latest" });
    if (cursor) params.set("cursor", cursor);
    const response = await composioRequest(env, `/triggers_types?${params}`);
    if (!response.ok) throw new Error(await upstreamError(response, `Event types unavailable (${response.status})`));
    const body = triggerTypePageSchema.parse(await response.json());
    for (const item of body.items) {
      const type = usableType(item);
      if (type?.toolkit === toolkit) types.push(type);
      else {
        const problem = typeProblem(item);
        const slug = (item as { slug?: unknown } | null)?.slug;
        if (problem !== null && typeof slug === "string") skipped.push({ slug: slug.toUpperCase(), reason: problem });
      }
    }
    const next = body.next_cursor || undefined;
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  const catalog = { types, skipped };
  rememberType(key, catalog);
  return catalog;
}

export async function triggerType(env: Env, slug: string): Promise<TriggerType | null> {
  const type = await lookupTriggerType(env, slug);
  return type === NEEDS_SETUP ? null : type;
}

/** Tells a type that needs setup on our side apart from one Composio does not know, so the person hears which. */
async function lookupTriggerType(env: Env, slug: string): Promise<TypeLookup> {
  const key = `type:${slug.toUpperCase()}`;
  const hit = cachedType<TypeLookup>(key);
  if (hit !== undefined) return hit;
  const response = await composioRequest(env, `/triggers_types/${encodeURIComponent(slug)}?toolkit_versions=latest`);
  // Composio answers 400, not 404, for a slug it does not know.
  if (response.status === 400 || response.status === 404) {
    await response.body?.cancel();
    rememberType(key, null);
    return null;
  }
  if (!response.ok) throw new Error(await upstreamError(response, `Event type unavailable (${response.status})`));
  const item = await response.json();
  const type = usableType(item) ?? (typeProblem(item) === "needs_webhook_endpoint_setup" ? NEEDS_SETUP : null);
  rememberType(key, type);
  return type;
}

export async function listTriggerTypes(url: URL, installation: EventInstallation, env: Env) {
  const requested = url.searchParams.get("toolkits");
  let toolkits: string[];
  if (requested !== null) {
    toolkits = [...new Set(requested.split(",").map((slug) => slug.trim().toLowerCase()).filter(Boolean))];
    if (toolkits.length > MAX_TYPE_TOOLKITS) return json({ error: `at most ${MAX_TYPE_TOOLKITS} toolkits per request` }, 400);
  } else {
    const accounts = await listConnectedAccounts(env, actingUser(installation), []);
    toolkits = [...new Set(accounts
      .filter((account) => /^active$/i.test(account.status ?? ""))
      .map((account) => account.toolkit?.slug?.toLowerCase() ?? "")
      .filter(Boolean))].sort();
  }
  if (toolkits.some((slug) => !TOOLKIT_SLUG.test(slug))) return json({ error: "invalid toolkit slug" }, 400);
  const loaded = toolkits.slice(0, MAX_TYPE_TOOLKITS);
  const entries = await Promise.all(loaded.map(async (toolkit) => {
    try {
      return [toolkit, await typesForToolkit(env, toolkit)] as const;
    } catch (error) {
      return [toolkit, { error: error instanceof Error ? error.message : String(error) }] as const;
    }
  }));
  return json({ toolkits: Object.fromEntries(entries), notLoaded: toolkits.slice(MAX_TYPE_TOOLKITS) });
}

export async function getTriggerType(slug: string, env: Env) {
  const type = await lookupTriggerType(env, slug);
  if (type === NEEDS_SETUP) {
    return json({ error: `${slug.toUpperCase()} can't be used yet: this event needs webhook setup on our side first. Pick another event this app offers.` }, 422);
  }
  return type ? json(type) : json({ error: "unknown or unsupported event type" }, 404);
}

export async function setRemoteEnabled(env: Env, triggerId: string, enabled: boolean): Promise<RemoteResult> {
  let response: Response;
  try {
    response = await composioRequest(env, `/trigger_instances/manage/${encodeURIComponent(triggerId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: enabled ? "enable" : "disable" }),
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  // 409: the instance is already in that state.
  if (response.ok || response.status === 409) {
    await response.body?.cancel();
    return "done";
  }
  if (response.status === 404) {
    await response.body?.cancel();
    return "missing";
  }
  return { error: await upstreamError(response, `Composio could not ${enabled ? "enable" : "disable"} the trigger (${response.status})`) };
}

export async function deleteRemote(env: Env, triggerId: string): Promise<RemoteResult> {
  let response: Response;
  try {
    response = await composioRequest(env, `/trigger_instances/manage/${encodeURIComponent(triggerId)}`, { method: "DELETE" });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (response.ok || response.status === 404) {
    await response.body?.cancel();
    return response.ok ? "done" : "missing";
  }
  const message = await upstreamMessage(response, `Composio could not delete the trigger (${response.status})`);
  // Same meaning as a 404, whatever the status.
  return /\btrigger instance not found\b/i.test(message) ? "missing" : { error: message.slice(0, 240) };
}

export async function listRemoteInstances(env: Env, userId: string): Promise<RemoteInstance[]> {
  const instances: RemoteInstance[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_INSTANCE_PAGES; page += 1) {
    const params = new URLSearchParams({ user_ids: userId, show_disabled: "true", limit: "50" });
    if (cursor) params.set("cursor", cursor);
    const response = await composioRequest(env, `/trigger_instances/active?${params}`);
    if (!response.ok) throw new Error(await upstreamError(response, `Trigger lookup failed (${response.status})`));
    const body = remoteInstancePageSchema.parse(await response.json());
    for (const item of body.items) {
      const parsed = remoteInstanceSchema.safeParse(item);
      if (parsed.success && (!parsed.data.user_id || parsed.data.user_id === userId)) instances.push(parsed.data);
    }
    const next = body.next_cursor || undefined;
    if (!next || seen.has(next)) return instances;
    seen.add(next);
    cursor = next;
  }
  throw new Error("Trigger inventory exceeded the pagination safety limit");
}

async function binding(env: Env, installationId: string, triggerId: string) {
  return env.DB.prepare(
    "SELECT composio_trigger_id, toolkit, trigger_slug, connected_account_id, created_at, disabled_at FROM trigger_bindings WHERE installation_id = ? AND composio_trigger_id = ?",
  ).bind(installationId, triggerId).first<BindingRow>();
}

/** Bindings other installations hold on the same instance: a desktop and its Cloud that act as one Composio user may
 *  both listen to it. The remote instance is changed only for the last one. */
export async function otherBindings(env: Env, installationId: string, triggerId: string, enabledOnly: boolean) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM trigger_bindings WHERE composio_trigger_id = ? AND installation_id != ?${enabledOnly ? " AND disabled_at IS NULL" : ""}`,
  ).bind(triggerId, installationId).first<{ n: number }>();
  return row?.n ?? 0;
}

const OTHER_BOUND_CHUNK = 90;

/** Batched form of otherBindings(..., false) for listTriggers, avoiding one D1 round-trip per unbound remote instance. */
async function otherBoundTriggerIds(env: Env, installationId: string, triggerIds: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let offset = 0; offset < triggerIds.length; offset += OTHER_BOUND_CHUNK) {
    const chunk = triggerIds.slice(offset, offset + OTHER_BOUND_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT composio_trigger_id FROM trigger_bindings WHERE installation_id != ? AND composio_trigger_id IN (${placeholders})`,
    ).bind(installationId, ...chunk).all<{ composio_trigger_id: string }>();
    for (const row of results) found.add(row.composio_trigger_id);
  }
  return found;
}

const followUnavailable = () => json({ error: "following conversations is not configured" }, 501);

/** Replaces a binding's followed conversations; run inside the batch that sets `follow_only`. One statement inserts
 *  them all, so a full list stays within the free plan's 50 D1 queries per request. */
function replaceFollowed(env: Env, installationId: string, triggerId: string, hashes: string[]) {
  return [
    env.DB.prepare("DELETE FROM followed_conversations WHERE installation_id = ? AND composio_trigger_id = ?").bind(installationId, triggerId),
    env.DB.prepare("INSERT OR IGNORE INTO followed_conversations (installation_id, composio_trigger_id, hash) SELECT ?1, ?2, value FROM json_each(?3)")
      .bind(installationId, triggerId, JSON.stringify(hashes)),
  ];
}

const followHashes = (secret: string, installationId: string, conversations: string[]) =>
  Promise.all(conversations.map((id) => followHash(secret, installationId, id)));

interface NewBinding {
  installationId: string;
  triggerId: string;
  toolkit: string;
  slug: string;
  connectedAccountId: string;
  now: number;
}

/** Saves a create's binding and answers whether it is follow-only. A create never narrows what an enabled binding
 *  already takes: an unfiltered one stays so, a filtered one gains `hashes`, or nothing when that would pass
 *  MAX_FOLLOWED ("full"). A new or disabled binding takes exactly what was asked. One batch, so racing creates
 *  cannot lose each other's conversations. */
async function saveBinding(env: Env, { installationId, triggerId, toolkit, slug, connectedAccountId, now }: NewBinding, hashes: string[] | null) {
  const key = [installationId, triggerId] as const;
  const list = JSON.stringify(hashes ?? []);
  const results = await env.DB.batch<{ follow_only: number; missing: number }>([
    // Reads disabled_at, so it runs before the upsert clears it.
    env.DB.prepare(
      `DELETE FROM followed_conversations WHERE installation_id = ?1 AND composio_trigger_id = ?2 AND NOT (?3 AND EXISTS (
         SELECT 1 FROM trigger_bindings WHERE installation_id = ?1 AND composio_trigger_id = ?2 AND disabled_at IS NULL AND follow_only = 1))`,
    ).bind(...key, hashes ? 1 : 0),
    env.DB.prepare(
      `INSERT INTO trigger_bindings (installation_id, composio_trigger_id, toolkit, trigger_slug, connected_account_id, created_at, follow_only)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (installation_id, composio_trigger_id) DO UPDATE SET
         toolkit = excluded.toolkit, trigger_slug = excluded.trigger_slug,
         connected_account_id = excluded.connected_account_id, disabled_at = NULL,
         follow_only = CASE WHEN excluded.follow_only = 0 OR trigger_bindings.disabled_at IS NOT NULL
           THEN excluded.follow_only ELSE trigger_bindings.follow_only END`,
    ).bind(...key, toolkit, slug, connectedAccountId, now, hashes ? 1 : 0),
    env.DB.prepare(
      `INSERT OR IGNORE INTO followed_conversations (installation_id, composio_trigger_id, hash)
       SELECT ?1, ?2, value FROM json_each(?3)
       WHERE (SELECT follow_only FROM trigger_bindings WHERE installation_id = ?1 AND composio_trigger_id = ?2) = 1
         AND (SELECT COUNT(*) FROM (
           SELECT hash FROM followed_conversations WHERE installation_id = ?1 AND composio_trigger_id = ?2
           UNION SELECT value FROM json_each(?3))) <= ?4`,
    ).bind(...key, list, MAX_FOLLOWED),
    env.DB.prepare(
      `SELECT follow_only, (SELECT COUNT(*) FROM json_each(?3) WHERE value NOT IN (
         SELECT hash FROM followed_conversations WHERE installation_id = ?1 AND composio_trigger_id = ?2)) AS missing
       FROM trigger_bindings WHERE installation_id = ?1 AND composio_trigger_id = ?2`,
    ).bind(...key, list),
  ]);
  const saved = results[3].results[0];
  if (!saved.follow_only) return false;
  return saved.missing ? "full" as const : true;
}

/** Composio returns the existing instance (and re-enables it) for a config it already has, so several local triggers
 *  can share one binding. A config change is a new create followed by deleting the old instance once no local
 *  trigger uses it: moving a shared binding in place would cut off the other triggers. */
export async function createTrigger(request: Request, installation: EventInstallation, env: Env, now = Date.now()) {
  const parsed = createSchema.safeParse(await readJsonBody(request, MAX_FOLLOW_BODY));
  if (!parsed.success) return json({ error: "slug, connectedAccountId and config (an object) are required; conversations is at most 200 ids" }, 400);
  const { slug, connectedAccountId, config, conversations } = parsed.data;
  if (conversations && !env.FOLLOW_HASH_KEY) return followUnavailable();
  // Ownership before anything else reaches Composio's trigger API.
  const accounts = await listConnectedAccounts(env, actingUser(installation), []);
  const account = accounts.find((candidate) => candidate.id === connectedAccountId);
  const toolkit = account?.toolkit?.slug?.toLowerCase();
  if (!account || !toolkit) return json({ error: "that connected account does not belong to this installation" }, 403);
  const lookup = await lookupTriggerType(env, slug);
  if (lookup === NEEDS_SETUP) {
    return json({ error: `${slug.toUpperCase()} can't be used yet: this event needs webhook setup on our side first. Pick another event this app offers.` }, 422);
  }
  if (!lookup) return json({ error: `unknown or unsupported event type ${slug}` }, 404);
  const type = lookup;
  if (type.toolkit !== toolkit) return json({ error: `${type.slug} is a ${type.toolkit} event, and that account is ${toolkit}` }, 400);
  const upsert = await composioRequest(env, `/trigger_instances/${encodeURIComponent(type.slug)}/upsert`, {
    method: "POST",
    body: JSON.stringify({
      connected_account_id: connectedAccountId,
      user_id: actingUser(installation),
      trigger_config: config,
      toolkit_versions: "latest",
    }),
  });
  if (!upsert.ok) {
    const error = await upstreamError(upsert, `Composio could not create the trigger (${upsert.status})`);
    return json({ error }, upsert.status === 400 || upsert.status === 422 ? 400 : 502);
  }
  const created = upsertResponseSchema.safeParse(await upsert.json().catch(() => null));
  if (!created.success) return json({ error: "Composio returned no trigger id" }, 502);
  const triggerId = created.data.trigger_id;
  const hashes = conversations ? await followHashes(env.FOLLOW_HASH_KEY!, installation.id, conversations) : [];
  const followOnly = await saveBinding(env, {
    installationId: installation.id, triggerId, toolkit, slug: type.slug, connectedAccountId, now,
  }, conversations ? hashes : null);
  if (followOnly === "full") {
    return json({ error: `this trigger already follows conversations and can follow at most ${MAX_FOLLOWED}; replace the list with PUT /v1/triggers/${triggerId}/follow` }, 409);
  }
  return json({ triggerId, slug: type.slug, toolkit, connectedAccountId, enabled: true, followOnly }, 201);
}

export async function updateTrigger(request: Request, triggerId: string, installation: EventInstallation, env: Env, now = Date.now()) {
  const parsed = updateSchema.safeParse(await readJsonBody(request, 1024));
  if (!parsed.success) {
    return json({ error: "send {enabled: true|false}; to change a config, create the new trigger and delete the old one" }, 400);
  }
  const { enabled } = parsed.data;
  if (!(await binding(env, installation.id, triggerId))) return json({ error: "no such trigger" }, 404);
  const remoteEnabled = enabled || (await otherBindings(env, installation.id, triggerId, true)) > 0;
  const result = await setRemoteEnabled(env, triggerId, remoteEnabled);
  if (result === "missing") return json({ error: "Composio no longer has this trigger; create it again", remote: "missing" }, 404);
  if (result !== "done") return json({ error: result.error }, 502);
  await env.DB.prepare("UPDATE trigger_bindings SET disabled_at = ? WHERE installation_id = ? AND composio_trigger_id = ?")
    .bind(enabled ? null : now, installation.id, triggerId)
    .run();
  return json({ triggerId, enabled });
}

export async function followConversations(request: Request, triggerId: string, installation: EventInstallation, env: Env) {
  const parsed = followSchema.safeParse(await readJsonBody(request, MAX_FOLLOW_BODY));
  if (!parsed.success) return json({ error: "send {conversations: null} or at most 200 conversation ids" }, 400);
  const { conversations } = parsed.data;
  if (!env.FOLLOW_HASH_KEY) return followUnavailable();
  if (!(await binding(env, installation.id, triggerId))) return json({ error: "no such trigger" }, 404);
  const hashes = conversations ? await followHashes(env.FOLLOW_HASH_KEY, installation.id, conversations) : [];
  await env.DB.batch([
    env.DB.prepare("UPDATE trigger_bindings SET follow_only = ? WHERE installation_id = ? AND composio_trigger_id = ?")
      .bind(conversations ? 1 : 0, installation.id, triggerId),
    ...replaceFollowed(env, installation.id, triggerId, hashes),
  ]);
  return json({ triggerId, followOnly: conversations !== null });
}

/** Leaves this installation with no trigger `triggerId`: its binding, queued events and drop counts go, and the
 *  Composio instance goes once nothing else binds it. An instance of this installation's Composio user that no
 *  installation binds (an upsert whose binding was never saved) is deleted too. */
export async function deleteTrigger(triggerId: string, installation: EventInstallation, env: Env) {
  const bound = await binding(env, installation.id, triggerId);
  if (!bound) {
    if ((await otherBindings(env, installation.id, triggerId, false)) > 0) return json({ removed: 0 });
    const remote = await listRemoteInstances(env, actingUser(installation));
    if (!remote.some((instance) => instance.id === triggerId)) return json({ removed: 0 });
    const result = await deleteRemote(env, triggerId);
    return typeof result === "object" ? json({ error: result.error }, 502) : json({ removed: 1 });
  }
  if ((await otherBindings(env, installation.id, triggerId, false)) === 0) {
    const result = await deleteRemote(env, triggerId);
    if (typeof result === "object") return json({ error: result.error }, 502);
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM trigger_bindings WHERE installation_id = ? AND composio_trigger_id = ?").bind(installation.id, triggerId),
    env.DB.prepare("DELETE FROM events WHERE installation_id = ? AND composio_trigger_id = ? AND acked_at IS NULL").bind(installation.id, triggerId),
    env.DB.prepare("DELETE FROM event_drops WHERE installation_id = ? AND composio_trigger_id = ?").bind(installation.id, triggerId),
  ]);
  return json({ removed: 1 });
}

/** This installation's bindings beside Composio's view of them, for the OMB server's reconciliation: a local trigger
 *  whose `remote.state` is "missing" is created again, an `unbound` instance (one no installation binds) is deleted,
 *  and an `enabled` that differs from `remote.state` is patched. */
export async function listTriggers(installation: EventInstallation, env: Env, now = Date.now()) {
  const [bindings, drops, usage, remoteResult] = await Promise.all([
    env.DB.prepare(
      "SELECT composio_trigger_id, toolkit, trigger_slug, connected_account_id, created_at, disabled_at FROM trigger_bindings WHERE installation_id = ? ORDER BY created_at, composio_trigger_id",
    ).bind(installation.id).all<BindingRow>(),
    env.DB.prepare("SELECT composio_trigger_id, reason, dropped, last_dropped_at FROM event_drops WHERE installation_id = ?")
      .bind(installation.id)
      .all<{ composio_trigger_id: string; reason: string; dropped: number; last_dropped_at: number }>(),
    env.DB.prepare(
      `SELECT
         COALESCE((SELECT queued FROM app_event_days WHERE day = ?2 AND installation_id = ?1), 0) AS events_today,
         (SELECT COUNT(*) FROM events WHERE installation_id = ?1 AND acked_at IS NULL) AS queued_events,
         COALESCE((SELECT SUM(bytes) FROM events WHERE installation_id = ?1 AND acked_at IS NULL), 0) AS queued_bytes`,
    ).bind(installation.id, utcDay(now)).first<{ events_today: number; queued_events: number; queued_bytes: number }>(),
    listRemoteInstances(env, actingUser(installation)).then(
      (instances) => ({ remote: instances as RemoteInstance[] | null, remoteError: undefined as string | undefined }),
      (error: unknown) => ({ remote: null as RemoteInstance[] | null, remoteError: error instanceof Error ? error.message : String(error) }),
    ),
  ]);
  const { remote, remoteError } = remoteResult;
  const remoteById = new Map((remote ?? []).map((instance) => [instance.id, instance]));
  const bound = new Set(bindings.results.map((row) => row.composio_trigger_id));
  const candidateUnbound = (remote ?? []).map((instance) => instance.id).filter((id) => !bound.has(id));
  if (candidateUnbound.length > 0) {
    for (const id of await otherBoundTriggerIds(env, installation.id, candidateUnbound)) bound.add(id);
  }
  const dropsByTrigger = new Map<string, Record<string, { count: number; lastAt: number }>>();
  for (const drop of drops.results) {
    let entry = dropsByTrigger.get(drop.composio_trigger_id);
    if (!entry) {
      entry = {};
      dropsByTrigger.set(drop.composio_trigger_id, entry);
    }
    entry[drop.reason] = { count: drop.dropped, lastAt: drop.last_dropped_at };
  }
  const triggers = bindings.results.map((row) => {
    const instance = remoteById.get(row.composio_trigger_id);
    const dropped = dropsByTrigger.get(row.composio_trigger_id) ?? {};
    return {
      triggerId: row.composio_trigger_id,
      slug: row.trigger_slug,
      toolkit: row.toolkit,
      connectedAccountId: row.connected_account_id,
      enabled: row.disabled_at === null,
      createdAt: row.created_at,
      remote: remote === null
        ? null
        : instance
          ? { state: instance.disabled_at ? "disabled" : "enabled", config: instance.trigger_config ?? {} }
          : { state: "missing" },
      dropped,
    };
  });
  const unbound = remote === null ? null : remote.filter((instance) => !bound.has(instance.id)).map((instance) => ({
    triggerId: instance.id,
    slug: instance.trigger_name ?? null,
    connectedAccountId: instance.connected_account_id ?? null,
    enabled: !instance.disabled_at,
  }));
  return json({
    triggers,
    unbound,
    ...(remoteError ? { remoteError } : {}),
    limits: eventLimits(installation),
    usage: {
      eventsToday: usage?.events_today ?? 0,
      queuedEvents: usage?.queued_events ?? 0,
      queuedBytes: usage?.queued_bytes ?? 0,
    },
  });
}
