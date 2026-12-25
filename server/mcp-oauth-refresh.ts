// What a refresh token's own state says about presenting it again. A server that replaces the token on every use
// (MausBot's sign-in relay, Supabase) revokes the whole grant when it sees one of them a second time, so a token it may
// have replaced is spent for good. A server that keeps it (Google's own endpoint, RFC 6749 section 6) hands the same
// token back, so a refresh whose answer was lost must not end the sign-in there.
import { isDeepStrictEqual } from "node:util";

import type { RelayBackoff } from "./google-sign-in-relay.ts";
import { neverSent, postForm, revokeTokens, tokensFrom, type ClientAuth } from "./mcp-oauth-form.ts";
import { GOOGLE_ACCOUNT_KEY, googleReadGrant, googleReadScopeViolation, isRelayRecord, type GoogleSignIn } from "./mcp-oauth-google.ts";
import type { McpOAuthRecord, McpOAuthStore } from "./mcp-oauth-store.ts";

/** What a refresh did, told to the cards that show it. */
export type McpRefreshOutcome = "refreshed" | "rejected" | "expired" | "unreachable";

/** How the server at a sign-in's token endpoint treats the refresh token it issued. */
export type RefreshTokenPolicy = "replaces" | "keeps";

/** How long a sent refresh token stays unusable while its answer may still arrive: past the request's own timeout, so a
 * server that keeps its token is asked again only when nothing can still be on its way. */
export const REFRESH_IN_FLIGHT_MS = 60_000;

/** `relay`: MausBot's own sign-in relay, which replaces the token on every use. Any other server may do either, so it is
 * treated as replacing: the safe side when the answer to a sent token was lost. */
export function refreshTokenPolicy(name: string, relay: boolean): RefreshTokenPolicy {
  return name === GOOGLE_ACCOUNT_KEY && !relay ? "keeps" : "replaces";
}

/** What a refresh token this store already marked as sent may be used for now.
 * - `present`: it was never sent, or its server keeps it and the attempt that sent it is over.
 * - `wait`: its answer may still arrive, so nothing is sent and nothing ends.
 * - `end`: its server may have replaced it, so presenting it again could revoke the grant. */
export type SentToken = "present" | "wait" | "end";

export function sentTokenState(policy: RefreshTokenPolicy, sentAt: number | undefined, now = Date.now()): SentToken {
  if (policy === "replaces") return "end";
  return sentAt !== undefined && now - sentAt < REFRESH_IN_FLIGHT_MS ? "wait" : "present";
}

/** The sign-in as the token exchange cares about: a diagnosis a probe writes while the request is out changes no token,
 * so it does not make the answer belong to another sign-in. */
const sameSignIn = (stored: McpOAuthRecord | undefined, started: McpOAuthRecord): boolean => stored !== undefined
  && isDeepStrictEqual({ ...stored, refused: undefined }, { ...started, refused: undefined });

export interface RefreshDeps {
  name: string;
  record: McpOAuthRecord;
  /** A server refused the token, so it is renewed whatever its expiry says. */
  forced: boolean;
  store: McpOAuthStore;
  google: GoogleSignIn;
  backoff: RelayBackoff;
  /** The `resource` this sign-in's requests name, if any (mcp-oauth.ts decides it). */
  resource: { resource?: string };
  post(endpoint: string, form: Record<string, string>, client?: ClientAuth): ReturnType<typeof postForm>;
  recordClient(record: McpOAuthRecord): ClientAuth | null;
  markNeedsSignIn(url: string): void;
}

/** One refresh of a sign-in's access token, and what became of the refresh token it presented. */
export async function renewSignIn({ name, record, forced, store, google, backoff, resource, post, recordClient, markNeedsSignIn }: RefreshDeps): Promise<{ token: string | null; outcome: McpRefreshOutcome | null }> {
  const tokens = record.tokens!;
  const stillValid = !forced && tokens.expiresAt !== undefined && tokens.expiresAt > Date.now();
  const client = recordClient(record);
  if (!tokens.refresh || !record.tokenEndpoint || !client) {
    if (stillValid) return { token: tokens.access, outcome: null };
    markNeedsSignIn(record.url);
    return { token: null, outcome: "expired" };
  }
  const relay = isRelayRecord(google, name, record);
  // MausBot's sign-in relay, when it asked to wait (Retry-After), is not asked again yet.
  if (relay && backoff.waiting(name)) return { token: stillValid ? tokens.access : null, outcome: "unreachable" };
  const sentBefore = store.spentRefreshFor(name);
  const policy = refreshTokenPolicy(name, relay);
  if (sentBefore === tokens.refresh) {
    const state = sentTokenState(policy, store.spentRefreshSentAt(name));
    if (state === "end") {
      markNeedsSignIn(record.url);
      return { token: null, outcome: "expired" };
    }
    if (state === "wait") return { token: stillValid ? tokens.access : null, outcome: "unreachable" };
    store.clearSpentRefresh(name, sentBefore);
  }
  // Remember it before the request leaves: if the answer is lost the server may have rotated it, and the next
  // attempt must not send it again.
  const sent = tokens.refresh;
  store.markSpentRefresh(name, sent);
  let answer: Awaited<ReturnType<typeof postForm>>;
  try {
    answer = await post(record.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh,
      ...resource,
    }, client);
  } catch (error) {
    // A connection that never opened sent nothing, so the token is still good. Any other lost answer keeps it spent,
    // because the server may have rotated it; but not through the relay, which keeps a replaced refresh token valid for
    // ten minutes. A server that keeps its token needs no clearing: its mark only holds until the attempt that sent it
    // is over, and then the token is presented again.
    if (relay || neverSent(error)) store.clearSpentRefresh(name, sent);
    if (!sameSignIn(store.get(name, record.url), record)) return { token: null, outcome: null };
    return { token: stillValid ? tokens.access : null, outcome: "unreachable" };
  }
  if (!sameSignIn(store.get(name, record.url), record)) return { token: null, outcome: null };
  if (answer.status >= 200 && answer.status < 300 && (answer.tooLarge || answer.unreadable)) {
    // The server answered, but the token it sent is unreadable here. One too large to read was processed in full, so a
    // server that keeps its refresh token still has it, and is asked again at once. One lost while being read may have
    // been replaced: its mark stands, and the wait it keeps holds the next attempt back until no answer can still be on
    // its way.
    if (answer.tooLarge && policy === "keeps") store.clearSpentRefresh(name, sent);
    const stillValidNow = !forced && tokens.expiresAt !== undefined && tokens.expiresAt > Date.now();
    return { token: stillValidNow ? tokens.access : null, outcome: "unreachable" };
  }
  const next = answer.status >= 200 && answer.status < 300 ? tokensFrom(answer.body, tokens, name === GOOGLE_ACCOUNT_KEY) : null;
  if (!next) {
    // Through MausBot's sign-in relay only Google's own invalid_grant ends a grant, and the relay's wrong_cloud (a sign-in
    // another Cloud received, which no retry can use here). Its other refusals are about this Cloud for now.
    const dead = relay ? answer.body.error === "invalid_grant" || answer.body.error === "wrong_cloud" : (answer.status === 400 || answer.status === 401)
      && (answer.body.error === "invalid_grant" || answer.body.error === "invalid_client");
    // The server answered without a token (busy, rate-limited, down for a moment): it issued nothing, so the token is
    // still good and the next attempt may present it.
    if (!dead) {
      store.clearSpentRefresh(name, sent);
      if (relay) backoff.note(name, answer.retryAfter);
      return { token: stillValid ? tokens.access : null, outcome: "unreachable" };
    }
    markNeedsSignIn(record.url);
    return { token: null, outcome: "rejected" };
  }
  if (name === GOOGLE_ACCOUNT_KEY && record.googleReadOnly) {
    const held = (tokens.scope ?? "").split(/\s+/).filter(Boolean);
    const violation = googleReadScopeViolation(answer.body.scope, held);
    if (!googleReadGrant(answer.body.scope) || violation) {
      markNeedsSignIn(record.url);
      if (violation) void revokeTokens(record.revocationEndpoint, next, client, post);
      return { token: null, outcome: "rejected" };
    }
  }
  // The server answered and kept the same refresh token: it is still valid (RFC 6749 section 6), so it may be
  // presented again later. A rotated token leaves its mark: the one that was sent is dead for good.
  if (next.refresh === sent) store.clearSpentRefresh(name, sent);
  // A diagnosis a probe wrote while the request was out still stands: a renewal does not change the app Google refuses.
  const refused = store.get(name, record.url)?.refused;
  store.put(name, { ...record, ...(refused ? { refused } : {}), state: "signed-in", tokens: next });
  return { token: next.access, outcome: "refreshed" };
}
