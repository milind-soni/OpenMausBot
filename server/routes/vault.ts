// No answer ever carries a saved value: a saved secret is only ever replaced. A Team Cloud member sees and deletes only
// the secrets of their own; an admin, only the team's and their own.
import { VAULT_SECRET_NAME_MAX, type LinkedSecret } from "../../shared/vault.ts";
import { atOwnersSeat } from "../owners-seat.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { McpKeys } from "../vault/mcp-keys.ts";
import { VAULT_VALUE_BODY_MAX_BYTES, VAULT_VALUE_MAX_BYTES } from "../vault/value-limits.ts";
import { TEAM_READER, type VaultReader, type VaultStore } from "../vault-store.ts";
import { isJson, parseBots, type LoginRouteDeps } from "./logins.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface VaultRouteDeps {
  logins: Pick<LoginRouteDeps, "list" | "botExists" | "onePassword" | "bitwarden" | "bitwardenSecrets">;
  secrets: Pick<VaultStore, "listSecrets" | "saveSecret" | "receiveSecret" | "updateSecret" | "removeSecret">;
  /** A linked password manager's secrets, listed beside the saved ones and changed only in the manager. */
  linked?: () => LinkedSecret[];
  /** Which MCP servers lose their key when a secret is deleted. */
  keys?: Pick<McpKeys, "usedBy">;
  /** Whose secrets this caller sees; absent: the team's, as an admin's. */
  reader?(auth: RequestAuth): VaultReader;
  /** A Team Cloud, where a secret with no person is the team's and is never overwritten by id; omitted counts as one. Off
   * it, the install's own secret can be sent again under its id (Send to My Cloud). */
  teamCloud?: boolean;
}

const SECRETS = "/api/vault/secrets";
const ID = /^[\w-]{1,128}$/u;

export const VAULT_ERRORS = {
  name: `Give the secret a name of at most ${VAULT_SECRET_NAME_MAX} characters.`,
  value: `Enter the secret. It can be at most ${VAULT_VALUE_MAX_BYTES} bytes.`,
} as const;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function cleanName(raw: string): string {
  return [...raw].map((ch) => (ch.charCodeAt(0) < 0x20 || ch === "\u007f" ? " " : ch)).join("").trim();
}

/** Absent leaves it. */
function parseName(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const name = typeof raw === "string" ? cleanName(raw) : "";
  return name && name.length <= VAULT_SECRET_NAME_MAX ? { ok: true, value: name } : { ok: false, error: VAULT_ERRORS.name };
}

function parseValue(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const value = typeof raw === "string" ? raw.trim() : "";
  return value && Buffer.byteLength(value) <= VAULT_VALUE_MAX_BYTES ? { ok: true, value } : { ok: false, error: VAULT_ERRORS.value };
}

export function createVaultRoutes(deps: VaultRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/vault" && !path.startsWith("/api/vault/")) return PASS;
    res.setHeader("cache-control", "no-store");
    const reader = deps.reader?.(auth) ?? TEAM_READER;
    const readable = (id: string) => deps.secrets.listSecrets(reader).some((secret) => secret.id === id);
    if (path === "/api/vault") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const { bitwarden, bitwardenSecrets } = deps.logins;
      if (!reader.team) {
        return json(res, 200, { logins: [], secrets: deps.secrets.listSecrets(reader), onePassword: { connected: false }, ...(bitwarden ? { bitwarden: { connected: false } } : {}),
          ...(bitwardenSecrets ? { bitwardenSecrets: { connected: false } } : {}) });
      }
      return json(res, 200, { logins: [...deps.logins.list(), ...deps.logins.onePassword.list(), ...(bitwarden?.list() ?? []), ...(bitwardenSecrets?.list() ?? [])],
        secrets: [...deps.secrets.listSecrets(reader), ...(deps.linked?.() ?? [])], onePassword: deps.logins.onePassword.status(),
        ...(bitwarden ? { bitwarden: bitwarden.status() } : {}), ...(bitwardenSecrets ? { bitwardenSecrets: bitwardenSecrets.status() } : {}) });
    }
    if (path !== SECRETS && !path.startsWith(`${SECRETS}/`)) return json(res, 404, { error: "not found" });
    if (!reader.team && method !== "DELETE") return json(res, 403, { error: "Only an admin can add or change a secret in the Vault." });
    // JSON only, so a form posted from another local page cannot add or change one.
    if (method !== "GET" && method !== "DELETE" && !isJson(req)) return json(res, 415, { error: "content-type must be application/json" });
    if (path === SECRETS) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const body = await readBody(req, VAULT_VALUE_BODY_MAX_BYTES);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "send the secret as a JSON object" });
      const name = parseName(body.name);
      if (!name.ok || name.value === undefined) return json(res, 400, { error: VAULT_ERRORS.name });
      const value = parseValue(body.value);
      if (!value.ok || value.value === undefined) return json(res, 400, { error: VAULT_ERRORS.value });
      const bots = parseBots(body.bots ?? "all", deps.logins.botExists);
      if (!bots.ok) return json(res, 400, { error: bots.error });
      const fields = { name: name.value, value: value.value, bots: bots.value ?? "all" };
      if (body.masked !== undefined && typeof body.masked !== "boolean") return json(res, 400, { error: "masked must be true or false" });
      if (body.masked === false && !atOwnersSeat(auth)) return json(res, 403, { error: "Only the owner or an admin can stop masking a secret." });
      if (body.id === undefined) return json(res, 201, { secret: deps.secrets.saveSecret({ ...fields, source: "settings", masked: body.masked }) });
      // A secret arriving from this person's computer keeps that computer's id, so an MCP server's `vault:<id>` still names it.
      if (typeof body.id !== "string" || !ID.test(body.id)) return json(res, 400, { error: "send the secret's id" });
      const received = deps.secrets.receiveSecret({ ...fields, id: body.id, person: reader.person ?? undefined, teamCloud: deps.teamCloud !== false, source: body.source === "card" ? "card" : "settings", ...(body.refOnly === true ? { refOnly: true } : {}) });
      return received ? json(res, 201, { secret: received }) : json(res, 404, { error: "no such secret" });
    }
    const id = path.slice(`${SECRETS}/`.length);
    if (!ID.test(id) || !readable(id)) return json(res, 404, { error: "no such secret" });
    if (method === "DELETE") {
      if (!deps.secrets.removeSecret(id)) return json(res, 404, { error: "no such secret" });
      const keysOff = deps.keys?.usedBy(id) ?? [];
      return json(res, 200, { ok: true, ...(keysOff.length ? { keysOff } : {}) });
    }
    if (method !== "PATCH") return json(res, 405, { error: "method not allowed" });
    const body = await readBody(req, VAULT_VALUE_BODY_MAX_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "send the change as a JSON object" });
    const name = parseName(body.name);
    if (!name.ok) return json(res, 400, { error: name.error });
    const value = parseValue(body.value);
    if (!value.ok) return json(res, 400, { error: value.error });
    const bots = parseBots(body.bots, deps.logins.botExists);
    if (!bots.ok) return json(res, 400, { error: bots.error });
    const masked: unknown = body.masked;
    if (masked !== undefined && typeof masked !== "boolean") return json(res, 400, { error: "masked must be true or false" });
    if (masked === false && !atOwnersSeat(auth)) return json(res, 403, { error: "Only the owner, at their own computer or signed in as an admin, can stop masking a secret." });
    const fields = {
      ...(name.value === undefined ? {} : { name: name.value }),
      ...(value.value === undefined ? {} : { value: value.value }),
      ...(bots.value === undefined ? {} : { bots: bots.value }),
    };
    const secret = deps.secrets.updateSecret(id, { ...fields, ...(typeof masked === "boolean" ? { masked } : {}) });
    return secret ? json(res, 200, { secret }) : json(res, 404, { error: "no such secret" });
  };
}
