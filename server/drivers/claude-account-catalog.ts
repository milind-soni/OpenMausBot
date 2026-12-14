// Claude Code 2.1.323 and later cache the signed-in account's served model catalog at
// `<config dir>/cache/model-catalog/<organizationUuid>-<first 12 hex of sha256(accountUuid)>-cc.json`:
// a version-2 file whose `catalog.config.models` are what its `/model` picker offers that account,
// including models no built-in list names yet (2.1.346).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelCatalog } from "../contracts.ts";
import { topLevelJsonMember } from "../setup-import.ts";

type ModelOption = ModelCatalog["options"][number];

/** The account config also keeps every project's history, so it can be far larger than the identity read from it. */
const ACCOUNT_FILE_MAX_BYTES = 32 * 1024 * 1024;
const CATALOG_FILE_MAX_BYTES = 4 * 1024 * 1024;
const ACCOUNT_MODEL_ID = /^claude-[a-z0-9.-]+(?:\[1m\])?$/i;
const UUID_LIKE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

const cleanLabel = (value: unknown): string =>
  typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80) : "";

/** The models one account-catalog file offers, or null when it is not the shape above: an unknown
 * version or surface says nothing, never "no models". */
export function parseClaudeAccountCatalog(text: string): { fetchedAt: number; options: ModelOption[] } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const file = raw as {
    version?: unknown;
    fetchedAt?: unknown;
    catalog?: { surface?: unknown; config?: { models?: unknown } };
  } | null;
  const models = file?.catalog?.config?.models;
  if (file?.version !== 2 || file.catalog?.surface !== "cc" || !Array.isArray(models)) return null;
  const options: ModelOption[] = [];
  const seen = new Set<string>();
  for (const entry of models as Array<Record<string, unknown> | null>) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!ACCOUNT_MODEL_ID.test(id) || seen.has(id) || entry?.disabled === true || entry?.hidden === true) continue;
    seen.add(id);
    const runtime = entry?.runtime as { max_input_tokens?: unknown } | undefined;
    const contextWindow = runtime?.max_input_tokens;
    options.push({
      id,
      label: cleanLabel(entry?.name) || cleanLabel(entry?.short_name) || id,
      ...(Number.isSafeInteger(contextWindow) && (contextWindow as number) > 0
        ? { contextWindow: contextWindow as number }
        : {}),
    });
  }
  return { fetchedAt: typeof file.fetchedAt === "number" && Number.isFinite(file.fetchedAt) ? file.fetchedAt : 0, options };
}

function readBounded(path: string, maxBytes: number): string | null {
  try {
    const found = statSync(path);
    if (!found.isFile() || found.size === 0 || found.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Whose catalog may be read: the `oauthAccount` of the account config beside the config dir
 * (`.claude.json` in `CLAUDE_CONFIG_DIR` or the home folder, `.config.json` in the config folder
 * on older installs). Null when nobody is signed in there. */
function signedInAccount(env: Record<string, string | undefined>, configDir: string): { org: string; account: string } | null {
  const home = env.HOME || env.USERPROFILE || homedir();
  const candidates = [
    join(configDir, ".config.json"),
    join(env.CLAUDE_CONFIG_DIR?.trim() ? configDir : home, ".claude.json"),
  ];
  for (const path of candidates) {
    let size = 0;
    try {
      const found = statSync(path);
      if (!found.isFile() || found.size === 0) continue;
      size = found.size;
    } catch {
      continue;
    }
    if (size > ACCOUNT_FILE_MAX_BYTES) return null;
    const text = readBounded(path, ACCOUNT_FILE_MAX_BYTES);
    const identity = text === null ? null : topLevelJsonMember(text, "oauthAccount") as
      { organizationUuid?: unknown; accountUuid?: unknown } | null;
    const org = typeof identity?.organizationUuid === "string" ? identity.organizationUuid.trim() : "";
    const account = typeof identity?.accountUuid === "string" ? identity.accountUuid.trim() : "";
    return UUID_LIKE.test(org) ? { org, account: UUID_LIKE.test(account) ? account : "" } : null;
  }
  return null;
}

/** Which account a saved model list belongs to, as a hash: the startup cache outlives a restart,
 * and rows read for one account must not be restored for another, or for nobody. Null when signed out. */
export function claudeAccountFingerprint(
  env: Record<string, string | undefined>,
  configDir: string,
): string | null {
  const identity = signedInAccount(env, configDir);
  return identity ? createHash("sha256").update(`${identity.org}\0${identity.account}`).digest("hex").slice(0, 32) : null;
}

/** The models the signed-in account's own catalog offers. Only that account's file is read: the
 * folder keeps every account that ever signed in on this machine, and a model granted to one of
 * them is not another's to see. Anything unreadable offers nothing, leaving the built-in list. */
export function readClaudeAccountModels(
  env: Record<string, string | undefined>,
  configDir: string,
): ModelOption[] {
  const identity = signedInAccount(env, configDir);
  if (!identity) return [];
  const folder = join(configDir, "cache", "model-catalog");
  let names: string[];
  if (identity.account) {
    const hash = createHash("sha256").update(identity.account).digest("hex").slice(0, 12);
    names = [`${identity.org}-${hash}-cc.json`];
  } else {
    try {
      names = readdirSync(folder).filter((name) => name.startsWith(`${identity.org}-`) && name.endsWith("-cc.json"));
    } catch {
      return [];
    }
  }
  let best: { fetchedAt: number; options: ModelOption[] } | null = null;
  for (const name of names) {
    const text = readBounded(join(folder, name), CATALOG_FILE_MAX_BYTES);
    const parsed = text === null ? null : parseClaudeAccountCatalog(text);
    if (parsed && (!best || parsed.fetchedAt > best.fetchedAt)) best = parsed;
  }
  return best?.options ?? [];
}
