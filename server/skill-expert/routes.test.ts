import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { SkillExpertInputError, type SkillExpertAnalysis, type SkillExpertRequest } from "./expert.ts";
import { createSkillExpertRoutes, SKILL_EXPERT_PATH } from "./routes.ts";

const ANALYSIS: SkillExpertAnalysis = {
  fixtureId: "bench-data-retention",
  title: "Retention",
  skill: { id: "bench-data-retention", name: "Data Retention Handoff" },
  prompts: ["apply-export-retention"],
  replicates: 1,
  deltas: { passRate: 0.5, tokens: 200, timeMs: 100 },
  flags: { nonDiscriminating: 0, highVariance: 0, nonDiscriminatingAssertions: [], highVarianceAssertions: [] },
  recommendation: "keep",
  reasons: ["ok"],
  report: {
    fixtureId: "bench-data-retention",
    title: "Retention",
    generatedAt: "2026-11-30T00:00:00.000Z",
    replicates: 1,
    prompts: [],
    assertions: [],
    summary: {
      withSkill: { passed: 1, total: 1, passRate: 1, durationMeanMs: 1, estimatedTokensMean: 1 },
      withoutSkill: { passed: 0, total: 1, passRate: 0, durationMeanMs: 0, estimatedTokensMean: 0 },
      flags: { nonDiscriminating: 0, highVariance: 0 },
    },
    errors: [],
  },
};

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function serve(analyze: (request: SkillExpertRequest) => Promise<SkillExpertAnalysis>) {
  const route = createSkillExpertRoutes({ analyze });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth: RequestAuth = req.headers["x-member"] === "1"
      ? { kind: "loopback", scopes: ["client"] }
      : { kind: "loopback", scopes: ["admin"] };
    void dispatchRoutes([route], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })
      .then((handled) => {
        if (!handled) json(res, 404, { error: "no route" });
      });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

function post(origin: string, body: string, headers: Record<string, string> = {}) {
  return fetch(origin + SKILL_EXPERT_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("skill expert route", () => {
  it("answers an admin with the analysis and hands the parsed request to the bench", async () => {
    const analyze = vi.fn(async (_request: SkillExpertRequest) => ANALYSIS);
    const origin = await serve(analyze);
    const response = await post(origin, JSON.stringify({ skill: "Data Retention Handoff", prompts: ["apply-export-retention"], replicates: 2 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ANALYSIS);
    expect(analyze).toHaveBeenCalledWith({ skill: "Data Retention Handoff", prompts: ["apply-export-retention"], replicates: 2 });
  });

  it("refuses a member or a bot's shell before it reads the body", async () => {
    const analyze = vi.fn(async () => ANALYSIS);
    const origin = await serve(analyze);
    const response = await post(origin, JSON.stringify({ fixture: "bench-data-retention" }), { "x-member": "1" });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "the skill expert needs an admin scope" });
    expect(analyze).not.toHaveBeenCalled();
  });

  it("stays out of every other path and method", async () => {
    const origin = await serve(async () => ANALYSIS);
    expect((await fetch(origin + "/api/other")).status).toBe(404);
    expect((await fetch(origin + SKILL_EXPERT_PATH)).status).toBe(404);
  });

  it("answers a bad body with its own status and never calls the bench", async () => {
    const analyze = vi.fn(async () => ANALYSIS);
    const origin = await serve(analyze);
    expect((await post(origin, "{")).status).toBe(400);
    const unknown = await post(origin, JSON.stringify({ fixture: "bench-data-retention", nope: true }));
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "unknown field nope; expected fixture, skill, prompts or replicates" });
    expect((await post(origin, JSON.stringify({ fixture: "x".repeat(5000) }))).status).toBe(413);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("passes a known input refusal through and hides an unexpected failure", async () => {
    const origin = await serve(async () => {
      throw new SkillExpertInputError("unknown skill bench fixture nope; available: bench-data-retention", 404);
    });
    const missing = await post(origin, JSON.stringify({ fixture: "nope" }));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "unknown skill bench fixture nope; available: bench-data-retention" });
  });

  it("answers 500 without the internal message when the bench throws something else", async () => {
    const origin = await serve(async () => {
      throw new Error("socket exploded at /secret/path");
    });
    const response = await post(origin, JSON.stringify({ fixture: "bench-data-retention" }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "the skill bench failed to run" });
  });
});
