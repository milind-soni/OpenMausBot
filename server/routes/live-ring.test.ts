import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createLiveRingRoutes } from "./live-ring.ts";

const companion = (device: string): RequestAuth => ({ kind: "loopback", scopes: ["admin", "client"], companionDevice: device });
const desktop: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function setup(live = true) {
  const answers: Array<[string, string, string]> = [];
  const route = createLiveRingRoutes({
    live: () => live,
    rings: { answer: (key, id, answer) => { answers.push([key, id, answer]); return key === "companion:phone-1" && id === "ring_1"; } },
  });
  return { route, answers };
}

describe("POST /api/live/ring/:id", () => {
  it("takes the ringing phone's answer, keyed by the phone that authenticated, never the body", async () => {
    const { route, answers } = setup();
    expect(await callRoute(route, { method: "POST", path: "/api/live/ring/ring_1", body: { answer: "answered" }, auth: companion("phone-1") }))
      .toEqual({ status: 200, body: { id: "ring_1", answer: "answered" } });
    expect(answers).toEqual([["companion:phone-1", "ring_1", "answered"]]);
  });

  it("is 404 for an unknown, expired or another phone's ring", async () => {
    const { route } = setup();
    expect((await callRoute(route, { method: "POST", path: "/api/live/ring/ring_1", body: { answer: "declined" }, auth: companion("phone-2") })).status).toBe(404);
    expect((await callRoute(route, { method: "POST", path: "/api/live/ring/ring_2", body: { answer: "declined" }, auth: companion("phone-1") })).status).toBe(404);
  });

  it("refuses a caller that is not a paired phone, an ended session, a bad answer or another method", async () => {
    const { route, answers } = setup();
    expect((await callRoute(route, { method: "POST", path: "/api/live/ring/ring_1", body: { answer: "answered" }, auth: desktop })).status).toBe(403);
    expect((await callRoute(setup(false).route, { method: "POST", path: "/api/live/ring/ring_1", body: { answer: "answered" }, auth: companion("phone-1") })).status).toBe(401);
    for (const body of [{ answer: "maybe" }, { answer: "answered", reason: "x" }, {}, "answered"]) {
      expect((await callRoute(route, { method: "POST", path: "/api/live/ring/ring_1", body, auth: companion("phone-1") })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await callRoute(route, { method: "GET", path: "/api/live/ring/ring_1", auth: companion("phone-1") })).status).toBe(405);
    expect(answers).toEqual([]);
    // Neighbours are not this route's.
    expect((await callRoute(route, { method: "POST", path: "/api/live/ring", body: { answer: "answered" }, auth: companion("phone-1") })).body.error).toMatch(/no route/);
    expect((await callRoute(route, { method: "POST", path: "/api/live/ring/ring_1/x", body: { answer: "answered" }, auth: companion("phone-1") })).body.error).toMatch(/no route/);
  });
});
