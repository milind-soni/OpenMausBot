import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { denyReason } from "../companion/src/routes.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

// The companion's mark alone makes a request a paired device's to the harness, so each phone call here is also
// checked against the companion's own allowlist.
describe("automations from a phone on a desktop pairing", () => {
  let fixture: VerificationServer;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  const owner = (method: string, path: string, body?: unknown) => call(method, path, body);
  const phone = (method: string, path: string, body?: unknown) => {
    expect(denyReason({ method, path: path.split("?")[0]!, authenticated: true }), `companion refuses ${method} ${path}`).toBeNull();
    return call(method, path, body, { "x-openmausbot-companion": "1" });
  };

  beforeAll(async () => {
    fixture = await launchVerificationServer();
  });
  afterAll(async () => {
    await fixture?.close();
  });

  it("schedules, changes and deletes a call, and never names a file on the computer", async () => {
    const [ada, bea] = await Promise.all(["Ada", "Bea"].map(async (name) => (await owner("POST", "/api/bots", { name })).body.bot));
    const schedule = { type: "daily", time: "09:30", weekdays: [1, 3, 5] };
    const made = await phone("POST", "/api/calendar-calls", { name: "Standup", description: "Blockers", botIds: [ada.id, bea.id], schedule, durationMinutes: 15 });
    expect(made.status, made.text).toBe(201);
    expect(made.body.call).toMatchObject({ name: "Standup", botIds: [ada.id, bea.id], schedule, durationMinutes: 15, attachments: [] });
    const id = made.body.call.id;
    expect((await phone("GET", "/api/calendar-calls")).body.calls.map((one: { id: string }) => one.id)).toEqual([id]);

    const file = { id: "att_1", name: "notes.txt", path: "/etc/hosts", size: 10, kind: "file" };
    for (const [method, path] of [["POST", "/api/calendar-calls"], ["PATCH", `/api/calendar-calls/${id}`]] as const) {
      const refused = await phone(method, path, { name: "Standup", botIds: [ada.id], schedule, attachments: [file] });
      expect(refused.status, `${method} ${refused.text}`).toBe(403);
    }
    const kept = await owner("PATCH", `/api/calendar-calls/${id}`, { attachments: [file] });
    expect(kept.status, kept.text).toBe(200);
    const renamed = await phone("PATCH", `/api/calendar-calls/${id}`, { name: "Daily standup", botIds: [ada.id] });
    expect(renamed.status, renamed.text).toBe(200);
    expect(renamed.body.call).toMatchObject({ name: "Daily standup", botIds: [ada.id], attachments: [file] });
    expect((await phone("PATCH", `/api/calendar-calls/${id}`, { attachments: [] })).body.call.attachments).toEqual([]);

    expect((await phone("DELETE", `/api/calendar-calls/${id}`)).status).toBe(200);
    expect((await owner("GET", "/api/calendar-calls")).body.calls).toEqual([]);
  });

  it("reads the app events a bot may watch and asks to make an app-event automation as the owner does", async () => {
    const bot = (await owner("POST", "/api/bots", { name: "Inbox" })).body.bot;
    const events = await phone("GET", `/api/app-triggers/events?botId=${bot.id}`);
    expect(events.status, events.text).toBe(200);
    expect(events.body).toEqual(await owner("GET", `/api/app-triggers/events?botId=${bot.id}`).then((answer) => answer.body));
    expect((await phone("GET", "/api/app-triggers/events?botId=nobody")).status).toBe(404);
    const draft = { botId: bot.id, app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", prompt: "Sort it", name: "Sort mail" };
    const refused = await phone("POST", "/api/app-triggers", draft);
    expect(refused.body.error).toMatch(/app events are unavailable/);
    expect(refused).toEqual(await owner("POST", "/api/app-triggers", draft));
    expect((await owner("GET", "/api/app-triggers")).body.triggers).toEqual([]);
  });

  it("makes, changes, tests, readdresses and deletes a webhook with the desktop editor's fields only", async () => {
    const bot = (await owner("POST", "/api/bots", { name: "Hooks" })).body.bot;
    const room = (await owner("POST", "/api/groups", { name: "Ops", memberIds: [bot.id] })).body.group;
    const draft = { name: "Deploys", prompt: "Summarize the deploy", botId: bot.id, runOn: "maus", enabled: true, verificationPending: false, eventTypes: ["push"], maxPendingRuns: 3 };
    const made = await phone("POST", "/api/webhooks", draft);
    expect(made.status, made.text).toBe(201);
    expect(made.body.webhook).toMatchObject({ name: "Deploys", botId: bot.id, eventTypes: ["push"], maxPendingRuns: 3 });
    expect(made.body.credential.url).toBe(`${made.body.credential.endpointUrl}/${encodeURIComponent(made.body.credential.secret)}`);
    const id = made.body.webhook.id;

    const listed = await phone("GET", "/api/webhooks");
    expect(listed.body.webhooks.map((one: { id: string }) => one.id)).toEqual([id]);
    expect(listed.text).not.toContain(made.body.credential.secret);

    for (const extra of [{ groupId: room.id }, { payloadFilter: { path: "ref", equals: "main" } }, { delivery: "post" }, { sameConversation: true }]) {
      expect((await phone("POST", "/api/webhooks", { ...draft, ...extra })).status, JSON.stringify(extra)).toBe(403);
      expect((await phone("PATCH", `/api/webhooks/${id}`, extra)).status, JSON.stringify(extra)).toBe(403);
    }
    expect((await owner("GET", "/api/webhooks")).body.webhooks).toHaveLength(1);

    const paused = await phone("PATCH", `/api/webhooks/${id}`, { enabled: false, verificationPending: false });
    expect(paused.status, paused.text).toBe(200);
    expect(paused.body.webhook.enabled).toBe(false);
    expect((await phone("POST", `/api/webhooks/${id}/test`, { event: "openmaus.test", message: "hi" })).status).toBe(202);
    const rotated = await phone("POST", `/api/webhooks/${id}/rotate`);
    expect(rotated.status, rotated.text).toBe(200);
    expect(rotated.body.credential.secret).not.toBe(made.body.credential.secret);
    expect(denyReason({ method: "GET", path: `/api/webhooks/${id}/address`, authenticated: true })?.status).toBe(403);

    expect((await phone("DELETE", `/api/webhooks/${id}`)).status).toBe(200);
    expect((await owner("GET", "/api/webhooks")).body.webhooks).toEqual([]);
  });
});
