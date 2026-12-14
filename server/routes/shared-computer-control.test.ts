import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createSharedComputerControlRoutes } from "./shared-computer-control.ts";

const PATH = "/api/desktop/shared-computer-control";
const loopback: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const pairedSession: RequestAuth = { kind: "session", via: "cookie", scopes: ["admin", "client"], session: { id: "s1" } as never };

function setup(opts: {
  enabled?: () => boolean;
  refusal?: string | null;
  acquireResult?: string | undefined;
} = {}) {
  const control = {
    acquire: vi.fn(() => opts.acquireResult),
    release: vi.fn(),
    renew: vi.fn(),
  };
  const route = createSharedComputerControlRoutes({
    enabled: opts.enabled ?? (() => true),
    computerRefusal: () => opts.refusal ?? null,
    control,
  });
  return { route, control };
}

describe("POST /api/desktop/shared-computer-control", () => {
  it("passes through when disabled or when method/path do not match", async () => {
    const disabled = setup({ enabled: () => false });
    expect((await callRoute(disabled.route, { method: "POST", path: PATH, body: { id: randomUUID(), action: "acquire" }, auth: loopback })).status).toBe(404);
    expect((await callRoute(setup().route, { method: "GET", path: PATH, auth: loopback })).status).toBe(404);
    expect((await callRoute(setup().route, { method: "POST", path: "/api/desktop/other", auth: loopback })).status).toBe(404);
  });

  it("rejects paired non-loopback sessions with 403", async () => {
    const { route, control } = setup();
    const reply = await callRoute(route, {
      method: "POST",
      path: PATH,
      body: { id: randomUUID(), action: "acquire" },
      auth: pairedSession,
    });
    expect(reply).toEqual({ status: 403, body: { error: "Local desktop only" } });
    expect(control.acquire).not.toHaveBeenCalled();
  });

  it("re-checks enabled() after reading the body and returns 404 when turned off", async () => {
    let active = true;
    const { route, control } = setup({
      enabled: () => {
        const current = active;
        active = false;
        return current;
      },
    });
    const reply = await callRoute(route, {
      method: "POST",
      path: PATH,
      body: { id: randomUUID(), action: "acquire" },
      auth: loopback,
    });
    expect(reply).toEqual({ status: 404, body: { error: `no route: POST ${PATH}` } });
    expect(control.acquire).not.toHaveBeenCalled();
  });

  it("rejects invalid lease payloads with 400", async () => {
    const { route } = setup();
    for (const body of [undefined, null, { id: "not-a-uuid", action: "acquire" }, { id: randomUUID(), action: "pause" }]) {
      const reply = await callRoute(route, { method: "POST", path: PATH, body, auth: loopback });
      expect(reply).toEqual({ status: 400, body: { error: "Invalid computer lease" } });
    }
  });

  it("handles acquire policy refusals, busy responses, and granted leases", async () => {
    const id = randomUUID();

    const refused = setup({ refusal: "Disabled by policy" });
    expect(await callRoute(refused.route, { method: "POST", path: PATH, body: { id, action: "acquire" }, auth: loopback })).toEqual({
      status: 403,
      body: { error: "Disabled by policy", code: "managed_policy" },
    });
    expect(refused.control.acquire).not.toHaveBeenCalled();

    const busy = setup({ acquireResult: "Another bot is using the screen" });
    expect(await callRoute(busy.route, { method: "POST", path: PATH, body: { id, action: "acquire" }, auth: loopback })).toEqual({
      status: 409,
      body: { error: "Another bot is using the screen", code: "bot" },
    });

    const granted = setup();
    expect(await callRoute(granted.route, { method: "POST", path: PATH, body: { id, action: "acquire" }, auth: loopback })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(granted.control.acquire).toHaveBeenCalledWith(id);
  });

  it("handles renew and release even when acquire would be refused by policy", async () => {
    const id = randomUUID();
    const { route, control } = setup({ refusal: "Disabled by policy" });

    expect(await callRoute(route, { method: "POST", path: PATH, body: { id, action: "renew" }, auth: loopback })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(control.renew).toHaveBeenCalledWith(id);

    expect(await callRoute(route, { method: "POST", path: PATH, body: { id, action: "release" }, auth: loopback })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(control.release).toHaveBeenCalledWith(id);
  });
});
