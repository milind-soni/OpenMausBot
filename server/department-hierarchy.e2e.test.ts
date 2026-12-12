import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

let fixture: VerificationServer;
const capabilityKey = "department-hierarchy-fixture";

const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, body: await response.json() as any };
};
const ok = async (method: string, path: string, body?: unknown, token?: string) => {
  const answer = await call(method, path, body, token);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};

beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: capabilityKey });
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("uses only the live ancestor chain in real bot prompts and team search after a move", async () => {
  const names = Array.from({ length: 16 }, (_, index) => `Level ${index}`);
  for (let index = 0; index < names.length; index++) {
    await ok("POST", "/api/sidebar-sections", { name: names[index], ...(index ? { parent: names[index - 1] } : {}), botIds: [] });
  }
  await ok("POST", "/api/sidebar-sections", { name: "Sibling", botIds: [] });
  await ok("PUT", "/api/section-context?section=Level%200", { text: "Root shared brief" });
  await ok("PUT", `/api/section-context?section=${encodeURIComponent(names.at(-1)!)}`, { text: "Leaf shared brief" });
  await ok("PUT", "/api/section-context?section=Sibling", { text: "Sibling private brief" });
  await ok("POST", "/api/team-memory?section=Level%200", { kind: "term", name: "Root fact", detail: "root visible" });
  await ok("POST", `/api/team-memory?section=${encodeURIComponent(names.at(-1)!)}`, { kind: "term", name: "Leaf fact", detail: "leaf visible" });
  await ok("POST", "/api/team-memory?section=Sibling", { kind: "term", name: "Sibling fact", detail: "sibling hidden" });
  const { bot } = await ok("POST", "/api/bots", { name: "Nested bot", section: names.at(-1) });
  const prompt = async () => (await ok("GET", `/api/bots/${bot.id}/system-prompt`)).sections as Array<{ id: string; text: string }>;
  const before = await prompt();
  const brief = before.find(section => section.id === "section-context")!.text;
  const memory = before.find(section => section.id === "team-memory")!.text;
  expect(brief).toContain("Root shared brief");
  expect(brief).toContain("Leaf shared brief");
  expect(brief).not.toContain("Sibling private brief");
  expect(memory).toContain("root visible");
  expect(memory).toContain("leaf visible");
  expect(memory).not.toContain("sibling hidden");
  const minted = await fetch(fixture.info.url + "/api/testing/internal-capability", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": capabilityKey },
    body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, kind: "agents" }),
  });
  expect(minted.status).toBe(201);
  const { token } = await minted.json() as { token: string };
  const found = await ok("GET", `/api/internal/session-search?fromBotId=${bot.id}&fromThreadId=${bot.threadId}&scope=team&q=${encodeURIComponent("Root fact")}`, undefined, token);
  expect(found.teamHits).toEqual([expect.objectContaining({ name: "Root fact", section: "Level 0" })]);
  await ok("PATCH", `/api/sidebar-sections?section=${encodeURIComponent(names.at(-1)!)}`, { parent: "Sibling" });
  const after = await prompt();
  expect(after.find(section => section.id === "section-context")!.text).toContain("Sibling private brief");
  expect(after.find(section => section.id === "section-context")!.text).not.toContain("Root shared brief");
  expect(after.find(section => section.id === "team-memory")!.text).toContain("sibling hidden");
  expect(after.find(section => section.id === "team-memory")!.text).not.toContain("root visible");
  expect((await call("DELETE", "/api/sidebar-sections?section=Sibling")).status).toBe(409);
  expect((await call("DELETE", `/api/sidebar-sections?section=${encodeURIComponent(names.at(-1)!)}`)).status).toBe(200);
}, 120_000);
