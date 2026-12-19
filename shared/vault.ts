/**
 * The Vault: saved logins (shared/logins.ts) and saved secrets, kept
 * encrypted on the computer OpenMausBot runs on. A bot uses a saved secret
 * through a one-use reference or a private file and never sees it. Clients
 * see a saved secret as a list row, never its value.
 */
import { CUSTOM_SECRET_LABEL_MAX } from "./credential-request.ts";
import type { LoginBots, OnePasswordItemRef } from "./logins.ts";

/** One saved secret as Settings shows it. There is no value field, and no
 * route ever returns one: a saved value is only ever replaced. */
export interface VaultSecret {
  id: string;
  /** What the person or the asking bot called it, such as Stripe secret key. */
  name: string;
  /** A bot's secure card, or Settings. */
  source: "card" | "settings";
  bots: LoginBots;
  /** Given on a card for OpenMausBot's own tools only, so it is never written to a file a bot's commands read. */
  refOnly?: true;
  /** Only `false` is ever present: absent, the held-secret scrubber masks its value. */
  masked?: false;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

export type MaskedEntrySource = "vault-secret" | "login-password" | "totp" | "github-token" | "onepassword" | "bitwarden" | "custom";

/** One value the held-secret scrubber masks, never with the value. `length` counts UTF-16 units, as the scrubber does.
 * `removable`: false for a value the Vault masks for its own safety (a login, a 2FA key, a sign-in token, a password
 * manager's credentials), which is never revealed or unmasked. */
export type MaskedEntry = { id: string; source: MaskedEntrySource; name: string; bots: LoginBots; /** Left out of a listing for anyone but the owner at their own seat, since a length narrows a guess. */ length?: number; removable: boolean; nameKey?: MaskedEntryNameKey };

/** The English names the server gives the masked entries it names itself. */
export const MASKED_ENTRY_NAMES = Object.freeze({
  customWord: "Custom word",
  githubToken: "GitHub sign-in token",
  onepasswordToken: "1Password service account token",
  bitwardenClientSecret: "Bitwarden API client secret",
  bitwardenPassword: "Bitwarden master password",
  bitwardenSecretsToken: "Bitwarden Secrets Manager access token",
});

/** Set only on an entry whose `name` the server generated, so a client translates it; a name the person typed has no key and is shown as typed. */
export type MaskedEntryNameKey = keyof typeof MASKED_ENTRY_NAMES;

export type MaskedScrubberSource = "email" | "icloud" | "telegram" | "boat";

/** A scrubber the server runs for a sign-in it holds, shown read-only: how many values it masks, never which. */
export interface MaskedScrubber {
  source: MaskedScrubberSource;
  count: number;
}

/** GET /api/vault/masked: everything masked that this admin may know of, without a value. */
export interface MaskedListing {
  entries: MaskedEntry[];
  scrubbers: MaskedScrubber[];
}

/** POST /api/vault/masked/words: a word to mask exactly as typed, for the bots named (never an empty list). */
export interface MaskedWordRequest {
  value: string;
  bots: LoginBots;
  label?: string;
}

export interface MaskedWordCreated {
  word: MaskedEntry;
}

/** POST /api/vault/masked/:id/reveal, at the owner's own seat only: only a custom word can be revealed. */
export interface MaskedReveal {
  value: string;
}

export const VAULT_SECRET_NAME_MAX = CUSTOM_SECRET_LABEL_MAX;
export const SECRET_VALUE_MAX_BYTES = 4_096;

/** The form two secret names are compared in: "Stripe secret key" and "stripe-secret-key" are one name. */
export function vaultNameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** A secret from a linked password manager, as the Vault lists it: its name and field names, never a value. It is
 * changed in the manager, and its group in the manager says which bots may use it. */
export interface LinkedSecret {
  id: string;
  name: string;
  /** Its other fields, each asked for as "<name> <field>"; the name alone is its main value. */
  fields: string[];
  source: "linked";
  /** Who it is linked from, such as 1password. */
  provider: string;
  bots: LoginBots;
  readOnly: true;
  lastUsedAt?: number;
  /** From 1Password: its item, and whether its bots are its own choice rather than its vault's. */
  onePassword?: OnePasswordItemRef;
}

/** A saved item a secure card offers under "Use a saved one": its name only. Picking it lets the asking bot use it. */
export interface VaultChoice {
  id: string;
  name: string;
  /** Who it is linked from, such as 1password; absent for one saved in the Vault. */
  provider?: string;
}
