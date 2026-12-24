// Security: only POST .../reveal answers with a masked value, only at the owner's seat, and never a locked one.
import { VAULT_SECRET_NAME_MAX, type MaskedEntry, type MaskedListing, type MaskedReveal, type MaskedScrubber, type MaskedWordCreated } from "../../shared/vault.ts";
import { atOwnersSeat } from "../owners-seat.ts";
import type { RequestAuth } from "../request-auth.ts";
import { VAULT_VALUE_BODY_MAX_BYTES } from "../vault/value-limits.ts";
import { maskedWordEntry, MaskedWordExistsError, type VaultReader, type VaultStore } from "../vault-store.ts";
import { isJson, parseBots, type LoginRouteDeps } from "./logins.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { cleanName } from "./vault.ts";

export interface VaultMaskedRouteDeps {
  logins: Pick<LoginRouteDeps, "botExists">;
  secrets: Pick<VaultStore, "maskedEntries" | "maskedWordValue" | "addMaskedWord" | "removeMaskedWord">;
  /** Whose secrets this caller may know of. */
  reader(auth: RequestAuth): VaultReader;
  /** The other sign-ins the server masks, each by source and count. */
  scrubbers(): MaskedScrubber[];
}

const MASKED = "/api/vault/masked";
const WORDS = `${MASKED}/words`;
const REVEAL = /^\/api\/vault\/masked\/([^/]+)\/reveal$/u;
const WORD = /^\/api\/vault\/masked\/words\/([^/]+)$/u;
const ID = /^[\w:-]{1,200}$/u;

export const VAULT_MASKED_ERRORS = {
  admin: "Only an admin can see or change what the Vault masks.",
  seat: "Only the owner, at their own computer or signed in as an admin, can reveal or unmask a value.",
  missing: "Nothing masked has that id.",
  locked: "The Vault keeps this value masked: it is locked.",
  secret: "Use PATCH /api/vault/secrets/:id with masked:false",
  value: "Enter the word to mask.",
  bots: "Choose every bot, or at least one bot, to mask the word for.",
  label: `Give the word a label of at most ${VAULT_SECRET_NAME_MAX} characters.`,
};

/** A client sends an id through encodeURIComponent, so a login's `totp:<id>` arrives as `totp%3A<id>`. */
function decodeId(raw: string): string | null {
  try {
    const id = decodeURIComponent(raw);
    return ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createVaultMaskedRoutes(deps: VaultMaskedRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== MASKED && !path.startsWith(`${MASKED}/`)) return PASS;
    res.setHeader("cache-control", "no-store");
    const reader = deps.reader(auth);
    if (!reader.team) return json(res, 403, { error: VAULT_MASKED_ERRORS.admin });
    // Looked up in what this reader may know of, so an id they may not see answers exactly as one that does not exist.
    const entry = (raw: string): MaskedEntry | undefined => {
      const id = decodeId(raw);
      return id === null ? undefined : deps.secrets.maskedEntries(undefined, reader).find((one) => one.id === id);
    };

    if (path === MASKED) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      // Beyond what the Vault list already shows (names and bots), a length and a scrubber's count are for the owner's seat only.
      const seat = atOwnersSeat(auth);
      const entries = deps.secrets.maskedEntries(undefined, reader).map(({ length, ...rest }) => (seat ? { ...rest, length } : rest));
      const listing: MaskedListing = { entries, scrubbers: seat ? deps.scrubbers() : [] };
      return json(res, 200, listing);
    }

    const reveal = REVEAL.exec(path);
    if (reveal) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!atOwnersSeat(auth)) return json(res, 403, { error: VAULT_MASKED_ERRORS.seat });
      if (!isJson(req)) return json(res, 415, { error: "content-type must be application/json" });
      const found = entry(reveal[1]);
      if (!found) return json(res, 404, { error: VAULT_MASKED_ERRORS.missing });
      if (!found.removable || found.source !== "custom") return json(res, 403, { error: VAULT_MASKED_ERRORS.locked });
      const value = deps.secrets.maskedWordValue(found.id);
      if (!value) return json(res, 404, { error: VAULT_MASKED_ERRORS.missing });
      const answer: MaskedReveal = { value };
      return json(res, 200, answer);
    }

    if (path === WORDS) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      // JSON only, so a form posted from another local page cannot add one.
      if (!isJson(req)) return json(res, 415, { error: "content-type must be application/json" });
      const body: unknown = await readBody(req, VAULT_VALUE_BODY_MAX_BYTES);
      if (!isRecord(body)) return json(res, 400, { error: "send the word as a JSON object" });
      const { value, label: rawLabel } = body;
      if (typeof value !== "string" || !value) return json(res, 400, { error: VAULT_MASKED_ERRORS.value });
      const bots = parseBots(body.bots, deps.logins.botExists);
      if (!bots.ok) return json(res, 400, { error: bots.error });
      if (bots.value === undefined || (Array.isArray(bots.value) && !bots.value.length)) return json(res, 400, { error: VAULT_MASKED_ERRORS.bots });
      const label = rawLabel === undefined ? undefined : typeof rawLabel === "string" ? cleanName(rawLabel) : null;
      if (label === null || (label !== undefined && label.length > VAULT_SECRET_NAME_MAX)) return json(res, 400, { error: VAULT_MASKED_ERRORS.label });
      try {
        const added = deps.secrets.addMaskedWord({ value, bots: bots.value, ...(label ? { label } : {}) });
        const created: MaskedWordCreated = { word: maskedWordEntry(added) };
        return json(res, 201, created);
      } catch (error) {
        if (error instanceof MaskedWordExistsError) return json(res, 409, { error: error.message });
        if (error instanceof RangeError) return json(res, 400, { error: error.message });
        throw error;
      }
    }

    const word = WORD.exec(path);
    if (word) {
      if (method !== "DELETE") return json(res, 405, { error: "method not allowed" });
      if (!atOwnersSeat(auth)) return json(res, 403, { error: VAULT_MASKED_ERRORS.seat });
      const found = entry(word[1]);
      if (!found) return json(res, 404, { error: VAULT_MASKED_ERRORS.missing });
      if (!found.removable) return json(res, 403, { error: VAULT_MASKED_ERRORS.locked });
      if (found.source !== "custom") return json(res, 400, { error: VAULT_MASKED_ERRORS.secret });
      return deps.secrets.removeMaskedWord(found.id) ? json(res, 200, { ok: true }) : json(res, 404, { error: VAULT_MASKED_ERRORS.missing });
    }
    return json(res, 404, { error: "not found" });
  };
}
