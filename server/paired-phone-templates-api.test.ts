import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { denyReason } from "../companion/src/routes.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

describe("adding a library template from a phone on a desktop pairing", () => {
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
  const phone = (method: string, path: string, body?: unknown) => {
    expect(denyReason({ method, path: path.split("?")[0]!, authenticated: true }), `companion refuses ${method} ${path}`).toBeNull();
    return call(method, path, body, { "x-openmausbot-companion": "1" });
  };
  const manifest = (name: string) => ({ format: "openmaus.team", version: 2, team: { name, members: [{ key: "helper", name: `${name} helper`, appearance: { color: "blue" } }] } });

  beforeAll(async () => {
    fixture = await launchVerificationServer();
  });
  afterAll(async () => {
    await fixture?.close();
  });

  it("adds a template as a new bot with the default access, and nothing a file may not set", async () => {
    const added = await phone("POST", "/api/teams/import?mode=add", manifest("Desk"));
    expect(added.status, added.text).toBe(201);
    const bot = added.body.bots[0];
    const stored = (await call("GET", "/api/bots")).body.bots.find((each: { id: string }) => each.id === bot.id);
    expect(stored.name).toBe("Desk helper");
    // Persona only: no folder, no computer, no connected apps, same defaults as a bot made on the desktop.
    expect(stored.cwd ?? null).toBeNull();
    expect(stored.composio).toBe(false);
  });

  it("refuses a working folder, a visibility, a project import and a backup restore", async () => {
    for (const query of ["?mode=project&cwd=%2Ftmp", "?visibility=admins", "?room=x", "?mode=replace"]) {
      const refused = await phone("POST", `/api/teams/import${query}`, manifest("Nope"));
      expect(refused.status, `${query} ${refused.text}`).toBe(403);
    }
    const backup = await phone("POST", "/api/teams/import?mode=add", { format: "openmaus.backup", version: 1 });
    expect(backup.status, backup.text).toBe(403);
    expect((await call("GET", "/api/bots")).body.bots.some((bot: { name: string }) => bot.name === "Nope helper")).toBe(false);
  });

  it("imports a library template or a GitHub link, never a folder of this computer or files it sends", async () => {
    for (const source of [{ path: "/etc" }, { files: { "bot.md": "x" } }]) {
      for (const path of ["/api/share/import", "/api/share/import?preview=1"]) {
        const refused = await phone("POST", path, source);
        expect(refused.status, `${path} ${refused.text}`).toBe(403);
      }
    }
    // A Team Cloud's own library: a desktop has none, so it answers that, not a refusal.
    const library = await phone("POST", "/api/share/import?preview=1", { library: "reporter" });
    expect(library.status, library.text).toBe(404);
    expect((await phone("GET", "/api/share/library")).status).toBe(404);
  });
});
