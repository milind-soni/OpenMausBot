import { describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createInternalMemoryRoutes, type InternalMemoryRouteDeps } from "./internal-memory.ts";

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function makeDeps(overrides: Partial<InternalMemoryRouteDeps> = {}): InternalMemoryRouteDeps {
  return {
    readBody: async () => ({ action: "append", text: "fact" }),
    cloudPersonalOwnTurnRefusal: () => false,
    memoryEnabled: true,
    cloudGuestDriven: () => false,
    outsideStaysHere: "Outside turns cannot write directly to memory.",
    submitOutsideMemory: vi.fn(() => ({ status: 201, body: { pending: true } })),
    roomCanFeedBot: () => true,
    ownersWrite: (write) => write(),
    prepareMemoryWrite: () => () => ({ ok: true, scope: "bot" }),
    appendLog: vi.fn(() => ({ ok: true, file: "memory/log/2026-12-15.md" })),
    onThreadSaved: vi.fn(),
    ...overrides,
  };
}

describe("/api/internal/memory and /api/internal/memory/log", () => {
  it("passes through non-matching paths and non-POST methods", async () => {
    const route = createInternalMemoryRoutes(makeDeps());
    expect((await callRoute(route, { method: "GET", path: "/api/internal/memory", auth })).status).toBe(404);
    expect((await callRoute(route, { method: "DELETE", path: "/api/internal/memory/log", auth })).status).toBe(404);
    expect((await callRoute(route, { method: "POST", path: "/api/internal/other", auth })).status).toBe(404);
  });

  it("enforces Cloud personal owner-only, memoryEnabled, outside-turn, and room visibility guards", async () => {
    const ownTurnBlocked = createInternalMemoryRoutes(makeDeps({ cloudPersonalOwnTurnRefusal: () => true }));
    expect(await callRoute(ownTurnBlocked, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 403,
      body: { error: "Notes can only be saved from a conversation that only the owner of this Cloud has written in." },
    });
    expect((await callRoute(ownTurnBlocked, { method: "POST", path: "/api/internal/memory/log", auth })).status).toBe(403);

    const disabled = createInternalMemoryRoutes(makeDeps({ memoryEnabled: false }));
    expect(await callRoute(disabled, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 403,
      body: { error: "Memory is disabled for this bot." },
    });

    const readBody = vi.fn(async () => ({ action: "append", text: "guest note" }));
    const submitOutsideMemory = vi.fn(() => ({ status: 201, body: { queued: true } }));
    const guest = createInternalMemoryRoutes(makeDeps({ cloudGuestDriven: () => true, readBody, submitOutsideMemory }));
    expect(await callRoute(guest, { method: "POST", path: "/api/internal/memory/log", auth })).toEqual({
      status: 403,
      body: { error: "Outside turns cannot write directly to memory." },
    });
    expect(readBody).not.toHaveBeenCalled();

    expect(await callRoute(guest, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 201,
      body: { queued: true },
    });
    expect(submitOutsideMemory).toHaveBeenCalledWith({ action: "append", text: "guest note" });

    const privateRoom = createInternalMemoryRoutes(makeDeps({ roomCanFeedBot: () => false }));
    expect(await callRoute(privateRoom, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 403,
      body: { error: "This room is visible to fewer people than you are, so notes from it can't go into your memory. Keep them in the room." },
    });
  });

  it("routes /api/internal/memory through ownersWrite with 200, 409 conflict, and 400 status codes", async () => {
    const onThreadSaved = vi.fn();
    const ownersWriteSpy = vi.fn();
    const updateMemory = vi.fn<() => ReturnType<InternalMemoryRouteDeps["prepareMemoryWrite"]> extends (...args: never[]) => infer R ? R : never>()
      .mockReturnValueOnce({ ok: true, scope: "thread" })
      .mockReturnValueOnce({ ok: true, file: "MEMORY.md" })
      .mockReturnValueOnce({ ok: false, code: "conflict", error: "already changed" })
      .mockReturnValueOnce({ ok: false, code: "invalid", error: "bad payload" });

    const route = createInternalMemoryRoutes(makeDeps({
      ownersWrite: async (write) => {
        ownersWriteSpy();
        return write();
      },
      prepareMemoryWrite: () => () => updateMemory(),
      onThreadSaved,
    }));

    expect(await callRoute(route, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 200,
      body: { ok: true, scope: "thread" },
    });
    expect(onThreadSaved).toHaveBeenCalledTimes(1);

    expect(await callRoute(route, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 200,
      body: { ok: true, file: "MEMORY.md" },
    });
    expect(onThreadSaved).toHaveBeenCalledTimes(1);

    expect(await callRoute(route, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 409,
      body: { ok: false, code: "conflict", error: "already changed" },
    });

    expect(await callRoute(route, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 400,
      body: { ok: false, code: "invalid", error: "bad payload" },
    });
    expect(ownersWriteSpy).toHaveBeenCalledTimes(4);
  });

  it("prepares memory writes before queuing ownersWrite", async () => {
    const events: string[] = [];
    let ownersAskDuringPrepare = true;
    const route = createInternalMemoryRoutes(makeDeps({
      prepareMemoryWrite: () => {
        const captured = ownersAskDuringPrepare;
        events.push(`prepare:${captured}`);
        return () => {
          events.push(`write:${captured}`);
          return { ok: true, ownersAsk: captured };
        };
      },
      ownersWrite: async (write) => {
        events.push("ownersWrite:start");
        await Promise.resolve();
        ownersAskDuringPrepare = false;
        return write();
      },
    }));

    expect(await callRoute(route, { method: "POST", path: "/api/internal/memory", auth })).toEqual({
      status: 200,
      body: { ok: true, ownersAsk: true },
    });
    expect(events).toEqual(["prepare:true", "ownersWrite:start", "write:true"]);
  });

  it("routes /api/internal/memory/log through ownersWrite with 200 and 400 status codes", async () => {
    const ownersWriteSpy = vi.fn();
    let body: unknown = { text: "shipped release" };
    const appendLog = vi.fn<InternalMemoryRouteDeps["appendLog"]>()
      .mockReturnValueOnce({ ok: true, file: "memory/log/2026-12-15.md" })
      .mockReturnValueOnce({ ok: false, code: "invalid", error: "memory_log needs the text of what happened." });

    const route = createInternalMemoryRoutes(makeDeps({
      readBody: async () => body,
      ownersWrite: async (write) => {
        ownersWriteSpy();
        return write();
      },
      appendLog,
    }));

    expect(await callRoute(route, { method: "POST", path: "/api/internal/memory/log", auth })).toEqual({
      status: 200,
      body: { ok: true, file: "memory/log/2026-12-15.md" },
    });
    expect(appendLog).toHaveBeenLastCalledWith("shipped release");

    body = null;
    expect(await callRoute(route, { method: "POST", path: "/api/internal/memory/log", auth })).toEqual({
      status: 400,
      body: { ok: false, code: "invalid", error: "memory_log needs the text of what happened." },
    });
    expect(appendLog).toHaveBeenLastCalledWith(undefined);
    expect(ownersWriteSpy).toHaveBeenCalledTimes(2);
  });
});
