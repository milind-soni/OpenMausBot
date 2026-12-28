import { PASS, type RouteHandler } from "./pass.ts";

export type InternalMemoryWriteResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; code?: string; [key: string]: unknown };

export interface InternalMemoryRouteDeps {
  readBody(): Promise<unknown>;
  cloudPersonalOwnTurnRefusal(): boolean;
  memoryEnabled: boolean;
  cloudGuestDriven(): boolean;
  outsideStaysHere: string;
  submitOutsideMemory(body: unknown): { status: number; body: unknown };
  roomCanFeedBot(): boolean;
  ownersWrite<T>(write: () => T): Promise<T> | T;
  prepareMemoryWrite(body: unknown): () => InternalMemoryWriteResult;
  appendLog(text: string): InternalMemoryWriteResult;
  onThreadSaved(): void;
}

/** Handles internal bot memory updates and daily log appends with Cloud, room, and owner-write guards. */
export function createInternalMemoryRoutes(deps: InternalMemoryRouteDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (method !== "POST" || (path !== "/api/internal/memory" && path !== "/api/internal/memory/log")) {
      return PASS;
    }

    // On a Cloud home only a provably-owner conversation writes memory: it loads into the owner's turns and can reach a lent Mac.
    if (deps.cloudPersonalOwnTurnRefusal()) {
      return json(res, 403, { error: "Notes can only be saved from a conversation that only the owner of this Cloud has written in." });
    }
    if (!deps.memoryEnabled) {
      return json(res, 403, { error: "Memory is disabled for this bot." });
    }
    if (deps.cloudGuestDriven()) {
      const proposed = path.endsWith("/log")
        ? { status: 403, body: { error: deps.outsideStaysHere } }
        : deps.submitOutsideMemory(await deps.readBody());
      return json(res, proposed.status, proposed.body);
    }
    if (!deps.roomCanFeedBot()) {
      return json(res, 403, { error: "This room is visible to fewer people than you are, so notes from it can't go into your memory. Keep them in the room." });
    }

    if (path === "/api/internal/memory") {
      const body = await deps.readBody();
      const write = deps.prepareMemoryWrite(body);
      const result = await deps.ownersWrite(write);
      if (result.ok && "scope" in result) deps.onThreadSaved();
      return json(res, result.ok ? 200 : result.code === "conflict" ? 409 : 400, result);
    }

    const body = await deps.readBody() as { text?: unknown } | null | undefined;
    const text = body && typeof body === "object" && !Array.isArray(body) ? body.text as string : undefined as unknown as string;
    const result = await deps.ownersWrite(() => deps.appendLog(text));
    return json(res, result.ok ? 200 : 400, result);
  };
}
