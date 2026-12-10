// A real server that is one person's alone takes the link their other places make to it, and ends those links once
// someone else can sign in. Disposable home; nothing outside this machine is asked.
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { PAIR_PATH, SYNC_PATH } from "./bot-link/protocol.ts";

it("a server that is one person's alone takes their links, and ends them once someone else can sign in", async () => {
  const fixture = await launchVerificationServer({});
  try {
    const base = fixture.info.url;
    const post = async (path: string, body: unknown, token?: string, more: Record<string, string> = {}) => {
      const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, ...(token ? { authorization: `Bearer ${token}` } : {}), ...more }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      return { status: response.status, level: response.headers.get("x-omb-bot-link"), body: await response.json() as Record<string, any> };
    };
    const takesLinks = async () => ((await (await fetch(`${base}/.well-known/openmausbot/environment`)).json()) as { capabilities: { botLink?: number } }).capabilities.botLink;
    const exchange = (token: string) => post(SYNC_PATH, { fresh: true, ack: 0, frames: [], wait: 0 }, token, { "x-omb-bot-link": "3" });
    // `openmausbot pair` on that server, then the link opened in the owner's app: a session of the admin scope.
    const owner = (await post("/api/auth/pair", { code: (await post("/api/auth/pairing", { label: "My desktop" })).body.code, label: "OpenMausBot app" })).body.token as string;
    const computer = { id: "desk-environment", name: "Desk" };

    expect(await takesLinks()).toBe(3);
    // Security: a pairing that does not say what kind of place asks would run here as a computer's.
    expect((await post(PAIR_PATH, { computer, name: "Garage server" }, owner)).status).toBe(400);
    const paired = await post(PAIR_PATH, { computer, name: "Garage server", kind: "computer" }, owner);
    expect(paired.status, JSON.stringify(paired.body)).toBe(200);
    const token = paired.body.token as string;
    expect(await exchange(token)).toMatchObject({ status: 200, level: "3" });

    // A link made for someone else, opened: from then on the server is no longer one person's own.
    const made = await post("/api/share/link", { address: "https://garage.example", audience: "guest" });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect((await post("/api/auth/pair", { code: made.body.code, label: "A friend's laptop" })).status).toBe(200);

    expect(await takesLinks()).toBeUndefined();
    expect(await exchange(token)).toMatchObject({ status: 403, body: { error: expect.stringContaining("no longer one person's own") } });
    expect((await post(PAIR_PATH, { computer, name: "Garage server", kind: "computer" }, owner)).status).toBe(403);
    // The link's own sign-in is gone, not only refused.
    expect((await exchange(token)).status).toBe(401);
  } finally { await fixture.close(); }
}, 120_000);
