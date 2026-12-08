import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { acpRuntimeFailure } from "./failure-words.ts";
import { classifyKimiError, describeKimiAccountError, kimiSignInExpired } from "./kimi-expired.ts";
import { KIMI_DEVICE_SIGN_IN, kimiSignInRefused } from "./kimi.ts";
import { endTurn, type AcpTurn } from "./turn-state.ts";

const EXPIRED = "Kimi's sign-in has expired. Sign in again in Settings → AI.";
let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omb-kimi-expired-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const emptyTurn = () => ({
  state: { text: "", stopped: false, producedItem: false, repliedText: false, toolsSinceShown: false, thoughtSinceTool: false },
  runningTools: new Set<string>(), endedToolIds: new Set<string>(), ownScreenToolIds: new Set<string>(), ownScreen: new Set<string>(),
  flushAssistantText() {},
}) as unknown as AcpTurn;
const signIn = (token: { access_token: string; refresh_token: string }) => {
  mkdirSync(join(root, ".kimi-code", "credentials"), { recursive: true });
  writeFileSync(join(root, ".kimi-code", "credentials", "kimi-code.json"), JSON.stringify(token));
};
// The same check Settings uses (KIMI_DEVICE_SIGN_IN.signedIn): a refused sign-in reads signed out there too.
const signedIn = (env: Record<string, string | undefined>) => KIMI_DEVICE_SIGN_IN.signedIn?.(env) === true;

describe("a Kimi turn whose sign-in no longer works", () => {
  it("says the sign-in expired for the prompt kimi-code refuses with auth_required, never for an MCP server's", () => {
    const refused = Object.assign(new Error('Authentication required: OAuth provider "managed:kimi-code" requires login before it can be used.'), { code: -32000 });
    expect(classifyKimiError(refused)).toBe("invalid_credentials");
    expect(classifyKimiError({ code: -32000, message: "Authentication required" })).toBe("invalid_credentials");
    expect(classifyKimiError({ code: -32000, message: "Authentication required: MCP server github needs a sign-in" })).toBeUndefined();
    expect(classifyKimiError({ code: -32603, message: "Internal error" })).toBeUndefined();
    expect(acpRuntimeFailure(refused, "Kimi", { message: describeKimiAccountError("invalid_credentials"), text: { key: "chat.notice.kimiSignInExpired" } }))
      .toEqual({ message: EXPIRED, text: { key: "chat.notice.kimiSignInExpired" } });
    // Out of credit stays the engine's own words.
    expect(describeKimiAccountError("insufficient_funds")).toBeUndefined();
  });

  it("ends a turn with nothing said signed out once kimi-code marked its sign-in refused, and as empty while it holds", () => {
    const env = { HOME: root };
    const lost = () => (kimiSignInRefused(env) ? kimiSignInExpired() : null);
    // Never signed in: an empty reply stays an empty reply.
    expect(kimiSignInRefused(env)).toBe(false);
    expect(endTurn(emptyTurn(), true, null, "Kimi", lost)).toMatchObject({ ok: false, stopReason: "empty_turn" });
    signIn({ access_token: "at-1", refresh_token: "rt-1" });
    expect(endTurn(emptyTurn(), true, null, "Kimi", lost)).toMatchObject({ ok: false, stopReason: "empty_turn" });
    signIn({ access_token: "", refresh_token: "" });
    expect(signedIn(env)).toBe(false);
    expect(endTurn(emptyTurn(), true, null, "Kimi", lost)).toEqual({
      ok: false, stopReason: "auth_required", error: { message: EXPIRED, text: { key: "chat.notice.kimiSignInExpired" }, setup: true }, finalText: null,
    });
  });
});
