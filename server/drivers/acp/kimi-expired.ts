// When a Kimi turn fails because its sign-in no longer works. kimi-code 2.5.2 answers a prompt whose sign-in its provider
// refused with -32000 "Authentication required: …" (mapPromptLaunchError, onTurnEnded); a turn that failed some other way
// on the way to a refresh ends as end_turn with nothing said, and the stored sign-in then reads as refused (its tombstone).
import type { ProviderErrorCode } from "../../contracts.ts";
import { noticeFailure } from "../../chat-notices.ts";
import type { AccountErrorCode } from "./core.ts";

const AUTH_REQUIRED = /^authentication required\b/i;
/** A refusal about an MCP server's sign-in is that server's, not Kimi's. */
const MCP_SERVER = /\bmcp\b/i;

export function classifyKimiError(error: unknown): ProviderErrorCode | undefined {
  const value = typeof error === "object" && error !== null ? error as { code?: unknown; message?: unknown } : null;
  const message = typeof value?.message === "string" ? value.message : "";
  return value?.code === -32000 && AUTH_REQUIRED.test(message) && !MCP_SERVER.test(message) ? "invalid_credentials" : undefined;
}

export const kimiSignInExpired = () => noticeFailure("chat.notice.kimiSignInExpired");

export function describeKimiAccountError(code: AccountErrorCode): string | undefined {
  return code === "invalid_credentials" ? kimiSignInExpired().message : undefined;
}
