import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { RingOutcome } from "../../shared/phone-push.ts";
import { callRoute } from "./call-route.ts";
import { createInternalCallPhoneRoutes } from "./internal-call-phone.ts";

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function setup(options: { refusal?: string | null; outcome?: RingOutcome; why?: string; body?: unknown } = {}) {
  const rung: Array<Record<string, string>> = [];
  const route = createInternalCallPhoneRoutes({
    readBody: async () => options.body ?? { reason: "The deploy finished and needs your yes" },
    refusal: () => options.refusal ?? null,
    turn: { botId: "bot_1", botName: "Scout", threadId: "th_1" },
    rings: { ring: async (input) => { rung.push(input); return { outcome: options.outcome ?? "answered", ...(options.why ? { why: options.why } : {}) }; } },
  });
  return { route, rung };
}

describe("/api/internal/call-phone", () => {
  it("rings with the bot's name and ids only, and tells the bot how the ring ended", async () => {
    const { route, rung } = setup();
    const answered = await callRoute(route, { method: "POST", path: "/api/internal/call-phone", auth });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ outcome: "answered" });
    expect(String(answered.body.text)).toMatch(/Live call/);
    expect(rung).toEqual([{ botId: "bot_1", botName: "Scout", threadId: "th_1" }]);
    for (const outcome of ["declined", "missed"] as const) {
      const reply = await callRoute(setup({ outcome }).route, { method: "POST", path: "/api/internal/call-phone", auth });
      expect(reply.body).toMatchObject({ outcome });
      expect(String(reply.body.text)).toMatch(/message/);
    }
    const unavailable = await callRoute(setup({ outcome: "unavailable", why: "The phone was rung less than 10 minutes ago." }).route, { method: "POST", path: "/api/internal/call-phone", auth });
    expect(unavailable.body).toMatchObject({ outcome: "unavailable" });
    expect(String(unavailable.body.text)).toContain("less than 10 minutes ago");
  });

  it("refuses a turn that may not ring, without ringing", async () => {
    const { route, rung } = setup({ refusal: "Only the owner's own turns can ring their phone." });
    expect(await callRoute(route, { method: "POST", path: "/api/internal/call-phone", auth })).toEqual({ status: 403, body: { error: "Only the owner's own turns can ring their phone." } });
    expect(rung).toEqual([]);
  });

  it("wants a short reason, and passes other paths and methods", async () => {
    for (const body of [{}, { reason: "" }, { reason: "x".repeat(201) }, { reason: 4 }]) {
      const { route, rung } = setup({ body });
      expect((await callRoute(route, { method: "POST", path: "/api/internal/call-phone", auth })).status, JSON.stringify(body)).toBe(400);
      expect(rung).toEqual([]);
    }
    const { route } = setup();
    expect((await callRoute(route, { method: "GET", path: "/api/internal/call-phone", auth })).status).toBe(404);
    expect((await callRoute(route, { method: "POST", path: "/api/internal/call-phones", auth })).status).toBe(404);
  });
});
