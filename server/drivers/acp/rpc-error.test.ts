import { describe, expect, it } from "vitest";
import { addHeldSecretScrubber } from "../../redact.ts";
import { acpMissingSession, acpRpcError, retryTransient, transientEntityNotFoundBackoff } from "./rpc-error.ts";

describe("acpMissingSession", () => {
  const cursor = "a09518ea-61e5-4534-8575-afbdb784a4b5";

  it("accepts OpenCode's invalidParams that carry only the rejected session id", () => {
    expect(acpMissingSession({ data: { sessionId: cursor } }, cursor)).toBe(true);
    expect(acpMissingSession({ data: { sessionId: cursor, model: "gone" } }, cursor)).toBe(false);
  });

  it("accepts Cursor's session/load message, which names the id and not a data field", () => {
    const error = acpRpcError({ code: -32602, message: `Invalid params: Session "${cursor}" not found` }, "session/load");
    expect(acpMissingSession(error, cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: `Session ${cursor} not found` }, "session/resume"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: `Session not found: ${cursor}` }, "session/resume"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: `Session not found: "${cursor}"` }, "session/resume"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: `Session not found: "${cursor}" (session/load)` }, "session/load"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: 'Session not found: "other-session"' }, "session/resume"), cursor)).toBe(false);
  });

  it("recognizes cursor-less -32000 missing-session errors on load/resume without swallowing -32603 or auth errors", () => {
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Session not found" }, "session/load"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Conversation not found." }, "session/resume"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Session not found (session/load)" }, "session/load"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Conversation not found", data: { sessionId: cursor } }, "session/resume"), cursor)).toBe(true);
    expect(acpMissingSession(acpRpcError({ code: -32603, message: "Session not found" }, "session/load"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32603, message: `Session not found: "${cursor}"` }, "session/resume"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32603, message: `Invalid params: Session "${cursor}" not found` }, "session/load"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32603, message: "Internal error", data: { sessionId: cursor } }, "session/resume"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: "Session not found" }, "session/load"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Authentication required" }, "session/resume"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Authentication required", data: { sessionId: cursor } }, "session/resume"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Conversation not found", data: { sessionId: "other" } }, "session/resume"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: `Session not found: "${cursor}"`, data: { sessionId: "other" } }, "session/resume"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32000, message: "Session not found" }, "session/prompt"), cursor)).toBe(false);
  });

  it("does not treat a bare invalidParams or another missing id as this session", () => {
    expect(acpMissingSession(acpRpcError({ code: -32602, message: "Invalid params" }, "session/load"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: "Invalid params: model not found" }, "session/load"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: `model gone not found for session "${cursor}"` }, "session/load"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: `Invalid params: Session "${cursor}" not found` }, "session/prompt"), cursor)).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: "Invalid params: Session \"session-10\" not found" }, "session/load"), "session-1")).toBe(false);
  });

  it("matches the original message when redaction removes the session id from what is shown", () => {
    const remove = addHeldSecretScrubber((text) => text.split(cursor).join("«secret»"));
    try {
      const error = acpRpcError({ code: -32602, message: `Invalid params: Session "${cursor}" not found` }, "session/load");
      const shown = error as Error & { acpDiagnostic?: string };
      expect(shown.message.includes(cursor)).toBe(false);
      expect(shown.acpDiagnostic?.includes(cursor)).toBe(false);
      expect(acpMissingSession(error, cursor)).toBe(true);
    } finally {
      remove();
    }
  });

  it("compares the session id as written, and still accepts either case in the surrounding words", () => {
    const upper = cursor.toUpperCase();
    const error = acpRpcError({ code: -32602, message: `invalid params: SESSION "${upper}" NOT FOUND` }, "session/load");
    expect(acpMissingSession(error, upper)).toBe(true);
    expect(acpMissingSession(error, cursor)).toBe(false);
  });

  it("does not treat an earlier missing-session line quoted inside another error as this failure", () => {
    const error = acpRpcError({
      code: -32602,
      message: "Invalid params: model not found",
      data: { details: `Session "${cursor}" not found (session/load)` },
    }, "session/load");
    expect(acpMissingSession(error, cursor)).toBe(false);
  });

  it("accepts Prime Agent's Unknown session reason only on session/load or session/resume for the exact cursor", () => {
    const loadError = acpRpcError({ code: -32602, message: "Invalid params", data: { reason: `Unknown session: ${cursor}` } }, "session/load");
    const resumeError = acpRpcError({ code: -32602, message: "Invalid params", data: { reason: `Unknown session: ${cursor}` } }, "session/resume");
    expect(acpMissingSession(loadError, cursor)).toBe(true);
    expect(acpMissingSession(resumeError, cursor)).toBe(true);
    expect(acpMissingSession(loadError, "other-session")).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: "Invalid params", data: { reason: "Unknown session: session-10" } }, "session/load"), "session-1")).toBe(false);
    expect(acpMissingSession(acpRpcError({ code: -32602, message: "Invalid params", data: { reason: `Unknown session: ${cursor}` } }, "session/prompt"), cursor)).toBe(false);
    expect(acpMissingSession({ code: -32602, message: "Invalid params", data: { reason: `Unknown session: ${cursor}` } }, cursor)).toBe(false);
  });
});

describe("retryTransient", () => {
  const ok = async <T>(value: T) => value;

  it("retries a transient transport blip once and succeeds", async () => {
    let calls = 0;
    const value = await retryTransient(async () => {
      calls++;
      if (calls === 1) throw acpRpcError({ code: -32603, message: "Internal error", data: { details: "HTTPSConnectionPool(host='oauth2.googleapis.com', port=443): Max retries exceeded with url: /token (Caused by SSLError(SSLEOFError(8, '[SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol (_ssl.c:1082)')))" } }, "authenticate");
      return "done";
    }, "authenticate", {});
    expect(value).toBe("done");
    expect(calls).toBe(2);
  });

  it("rethrows when the retry fails too", async () => {
    let calls = 0;
    await expect(retryTransient(async () => {
      calls++;
      throw new Error("fetch failed");
    }, "authenticate", {})).rejects.toThrow("fetch failed");
    expect(calls).toBe(2);
  });

  it("never retries an auth refusal or an invalid request", async () => {
    for (const message of ["Authentication required (authenticate)", "Request failed (authenticate)", "authenticate timed out"]) {
      let calls = 0;
      await expect(retryTransient(async () => {
        calls++;
        throw new Error(message);
      }, "authenticate", {})).rejects.toThrow();
      expect(calls).toBe(1);
    }
  });

  it("retries transient Antigravity HTTP 404 NOT_FOUND once with backoff", async () => {
    const waits: number[] = [];
    let calls = 0;
    const value = await retryTransient(async () => {
      calls++;
      if (calls === 1) {
        throw acpRpcError({ code: -32603, message: "Internal error", data: { details: "NOT_FOUND (code 404): Requested entity was not found." } }, "authenticate");
      }
      return "done";
    }, "authenticate", {}, undefined, 2, async (ms) => { waits.push(ms); });
    expect(value).toBe("done");
    expect(calls).toBe(2);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(750);
    expect(waits[0]).toBeLessThanOrEqual(1250);
  });

  it("never retries permanent 404s in retryTransient", async () => {
    for (const details of ["NOT_FOUND (code 404): model not found", "HTTP 404 Not Found: invalid endpoint URL"]) {
      const waits: number[] = [];
      let calls = 0;
      await expect(retryTransient(async () => {
        calls++;
        throw acpRpcError({ code: -32603, message: "Internal error", data: { details } }, "authenticate");
      }, "authenticate", {}, undefined, 2, async (ms) => { waits.push(ms); })).rejects.toThrow();
      expect(calls).toBe(1);
      expect(waits).toEqual([]);
    }
  });

  it("returns interruptible backoff only for retryable transient 404 RPC failures", async () => {
    const transient = transientEntityNotFoundBackoff(
      acpRpcError({ code: -32603, message: "Internal error", data: { details: "NOT_FOUND (code 404): Requested entity was not found." } }, "session/prompt"),
      "Internal error: NOT_FOUND (code 404): Requested entity was not found. (session/prompt)",
    );
    expect(transient).not.toBeNull();
    transient?.cancel();
    await expect(transient?.promise).resolves.toBe("cancelled");

    expect(transientEntityNotFoundBackoff(
      acpRpcError({ code: -32602, message: "Invalid params", data: { details: "NOT_FOUND (code 404): Requested entity was not found." } }, "session/prompt"),
      "Invalid params: NOT_FOUND (code 404): Requested entity was not found. (session/prompt)",
    )).toBeNull();

    expect(transientEntityNotFoundBackoff(
      acpRpcError({ code: -32603, message: "Internal error", data: { details: "HTTP 404: model not found" } }, "session/prompt"),
      "Internal error: HTTP 404: model not found (session/prompt)",
    )).toBeNull();
  });

  it("rejects NON_RETRYABLE_RPC_CODES in retryTransient even when details look like transient 404", async () => {
    for (const code of [-32700, -32600, -32601, -32602]) {
      const waits: number[] = [];
      let calls = 0;
      const message = code === -32602 ? "Invalid params" : "RPC error";
      await expect(retryTransient(async () => {
        calls++;
        throw acpRpcError({ code, message, data: { details: "NOT_FOUND (code 404): Requested entity was not found." } }, "authenticate");
      }, "authenticate", {}, undefined, 2, async (ms) => { waits.push(ms); })).rejects.toThrow();
      expect(calls).toBe(1);
      expect(waits).toEqual([]);
    }
  });

  it("returns null from transientEntityNotFoundBackoff for compound terminal + 404 errors", () => {
    for (const details of [
      "HTTP 404 NOT_FOUND: Requested entity was not found. model not found",
      "API Error: 410: NOT_FOUND (code 404): Requested entity was not found.",
      "NOT_FOUND (code 404): Requested entity was not found. no such thread",
      "NOT_FOUND (code 404): Requested entity was not found. cancelled by user",
      "HTTP 403 Forbidden: NOT_FOUND (code 404): Requested entity was not found.",
    ]) {
      expect(transientEntityNotFoundBackoff(
        acpRpcError({ code: -32603, message: "Internal error", data: { details } }, "session/prompt"),
        `Internal error: ${details} (session/prompt)`,
      )).toBeNull();
      expect(transientEntityNotFoundBackoff({ code: -32603 }, details)).toBeNull();
    }
  });

  it("passes a clean result through untouched", async () => {
    expect(await retryTransient(() => ok({ id: 1 }), "authenticate", {})).toEqual({ id: 1 });
  });
});
