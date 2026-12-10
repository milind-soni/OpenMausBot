// A self-hosted server several people use without an email allow-list: a phone paired to chat only, or two admins named
// in Settings. Each other person's reactions are their own key, while the server's own person reacts as "user" wherever
// they are, so their earlier reactions stay theirs as people come and go. The chat names the others' lines.
import { describe, expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";

const REMOTE = { "x-forwarded-for": "198.51.100.21", "x-forwarded-proto": "https" };

type Fixture = Awaited<ReturnType<typeof launchVerificationServer>>;

function client(fixture: Fixture) {
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: await response.json() as any };
  };
}

/** A paired device signing in from elsewhere, as a phone does. */
async function pair(api: ReturnType<typeof client>, scopes: string[], label: string) {
  const opened = await api("POST", "/api/auth/pairing", { scopes, label });
  expect(opened.status, JSON.stringify(opened.body)).toBe(200);
  const paired = await api("POST", "/api/auth/pair", { code: opened.body.code, label }, REMOTE);
  expect(paired.status, JSON.stringify(paired.body)).toBe(200);
  return { ...REMOTE, authorization: `Bearer ${paired.body.token}` };
}

const sessionOf = async (api: ReturnType<typeof client>, headers: Record<string, string> = {}) =>
  (await api("GET", "/api/auth/session", undefined, headers)).body as { reactor?: string; speaker?: string };
const reactorOf = async (api: ReturnType<typeof client>, headers: Record<string, string> = {}) => (await sessionOf(api, headers)).reactor;
const speakerOf = async (api: ReturnType<typeof client>, headers: Record<string, string> = {}) => (await sessionOf(api, headers)).speaker;

describe("speaker labels on a self-hosted server without an email allow-list", () => {
  it("keys a phone paired to chat only apart from the person at this computer, whose lines stay unnamed", async () => {
    const fixture = await launchVerificationServer();
    const api = client(fixture);
    try {
      // A code nobody redeemed is nobody yet.
      expect((await api("POST", "/api/auth/pairing", { scopes: ["client"], label: "Unused" })).status).toBe(200);
      expect(await sessionOf(api)).not.toHaveProperty("speaker");
      const phone = await pair(api, ["client"], "Kitchen phone");
      expect(await reactorOf(api)).toBeUndefined();
      expect(await speakerOf(api)).toBe("loopback");
      const phoneKey = await reactorOf(api, phone);
      expect(phoneKey).toMatch(/^p_[\w-]{22}$/);
      expect(await speakerOf(api, phone)).toBe(phoneKey);

      const bot = (await api("POST", "/api/bots", { name: "Scout" }, { origin: fixture.info.url })).body.bot as { id: string; threadId: string };
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "from the kitchen" }, phone)).status).toBe(202);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "from this computer" }, { origin: fixture.info.url })).status).toBe(202);
      const lines = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`, undefined, { origin: fixture.info.url })).body.messages as Array<{ role: string; id: string; text?: string; sender?: { name: string; id: string } }>;
      expect(lines.find((line) => line.text === "from the kitchen")?.sender).toEqual({ name: "Kitchen phone", id: phoneKey });
      // The person at this computer has no session, so nothing names them and no label is drawn over their own line.
      expect(lines.find((line) => line.text === "from this computer")?.sender).toBeUndefined();

      const said = lines.find((line) => line.role === "bot" && line.text) as { id: string };
      const react = (headers: Record<string, string>) =>
        api("POST", `/api/threads/${bot.threadId}/messages/${said.id}/reactions`, { emoji: "👍", on: true }, headers);
      expect((await react(phone)).body.message.reactions).toEqual([{ emoji: "👍", by: phoneKey, name: "Kitchen phone", at: expect.any(Number) }]);
      expect((await react({ origin: fixture.info.url })).body.message.reactions).toEqual([
        { emoji: "👍", by: phoneKey, name: "Kitchen phone", at: expect.any(Number) },
        { emoji: "👍", by: "user", at: expect.any(Number) },
      ]);
    } finally {
      await fixture.close();
    }
  }, 90_000);

  it("counts two admins named in Settings as two people, though neither has paired yet", async () => {
    const fixture = await launchVerificationServer();
    const api = client(fixture);
    try {
      expect(await speakerOf(api)).toBeUndefined();
      expect((await api("PUT", "/api/config", { signIn: { admins: ["ada@example.test", "grace@example.test"] } }, { origin: fixture.info.url })).status).toBe(200);
      expect(await speakerOf(api)).toBe("loopback");
      expect(await reactorOf(api)).toBeUndefined();
    } finally {
      await fixture.close();
    }
  }, 90_000);

  it("leaves a server one person uses alone: no key at this computer, and a paired admin still reacts as \"user\"", async () => {
    const fixture = await launchVerificationServer();
    const api = client(fixture);
    try {
      const admin = await pair(api, ["admin", "client"], "Ada's laptop");
      expect(await reactorOf(api)).toBeUndefined();
      expect(await reactorOf(api, admin)).toBeUndefined();

      const bot = (await api("POST", "/api/bots", { name: "Scout" }, { origin: fixture.info.url })).body.bot as { id: string; threadId: string };
      const greeting = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`, undefined, { origin: fixture.info.url })).body.messages
        .find((line: { role: string; text?: string }) => line.role === "bot" && line.text) as { id: string };
      for (const headers of [admin, { origin: fixture.info.url }]) {
        const reacted = await api("POST", `/api/threads/${bot.threadId}/messages/${greeting.id}/reactions`, { emoji: "❤️", on: true }, headers);
        expect(reacted.body.message.reactions).toEqual([{ emoji: "❤️", by: "user", at: expect.any(Number) }]);
      }
    } finally {
      await fixture.close();
    }
  }, 90_000);

  it("keeps the owner's reactions theirs when someone else pairs, so they can still take one back", async () => {
    const fixture = await launchVerificationServer();
    const api = client(fixture);
    try {
      const admin = await pair(api, ["admin", "client"], "Ada's laptop");
      const bot = (await api("POST", "/api/bots", { name: "Scout" }, { origin: fixture.info.url })).body.bot as { id: string; threadId: string };
      const greeting = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`, undefined, { origin: fixture.info.url })).body.messages
        .find((line: { role: string; text?: string }) => line.role === "bot" && line.text) as { id: string };
      const react = (headers: Record<string, string>, on: boolean) =>
        api("POST", `/api/threads/${bot.threadId}/messages/${greeting.id}/reactions`, { emoji: "❤️", on }, headers);
      expect((await react(admin, true)).body.message.reactions).toEqual([{ emoji: "❤️", by: "user", at: expect.any(Number) }]);

      await pair(api, ["client"], "Kitchen phone");
      expect(await reactorOf(api, admin)).toBeUndefined();
      expect(await speakerOf(api, admin)).toMatch(/^p_[\w-]{22}$/);
      expect((await react(admin, false)).body.message.reactions ?? []).toEqual([]);
      expect((await react({ origin: fixture.info.url }, true)).body.message.reactions).toEqual([{ emoji: "❤️", by: "user", at: expect.any(Number) }]);
    } finally {
      await fixture.close();
    }
  }, 90_000);
});
