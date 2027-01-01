import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

describe("names people choose on a self-hosted server", () => {
  it("labels each signed-in person's lines with the name they chose, while the owner's computer keeps the profile's", async () => {
    const fixture = await launchVerificationServer();
    const remote = { "x-forwarded-for": "198.51.100.21", "x-forwarded-proto": "https" };
    const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${fixture.info.url}${path}`, {
        method, headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const pair = async (label: string) => {
      const opened = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
      const paired = await api("POST", "/api/auth/pair", { code: opened.body.code, label }, remote);
      expect(paired.status).toBe(200);
      return { ...remote, authorization: `Bearer ${paired.body.token}` };
    };
    try {
      expect((await api("PUT", "/api/config", { profile: { name: "Ada Lovelace" } })).status).toBe(200);
      const grace = await pair("Grace's laptop");
      const guest = await pair("Guest phone");
      expect((await api("GET", "/api/me")).status).toBe(404);
      expect((await api("GET", "/api/me", undefined, guest)).body).toEqual({ displayName: "", shownAs: "Guest phone" });
      expect((await api("PUT", "/api/me", { displayName: "Grace\u0007" }, grace)).status).toBe(400);
      expect((await api("PUT", "/api/me", { displayName: " Grace Hopper " }, grace)).body).toEqual({ displayName: "Grace Hopper", shownAs: "Grace Hopper" });
      if (process.platform !== "win32") expect(statSync(join(fixture.info.dataDir, "person-names.json")).mode & 0o777).toBe(0o600);

      const bot = (await api("POST", "/api/bots")).body.bot as { id: string; threadId: string };
      for (const [headers, text] of [[grace, "from grace"], [guest, "from the guest"]] as const) {
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text }, headers)).status).toBe(202);
      }
      const turn = await runControlOmb(["wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30", "--url", fixture.info.url]);
      expect(turn).toMatchObject({ status: "settled" });
      const lines = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as Array<{ text?: string; sender?: { name: string } }>;
      expect(lines.find((line) => line.text === "from grace")?.sender?.name).toBe("Grace Hopper");
      expect(lines.find((line) => line.text === "from the guest")?.sender?.name).toBe("Guest phone");
    } finally {
      await fixture.close();
    }
  }, 60_000);

  it("names a phone by the label the admin gave its code, though the app sends its own device name", async () => {
    const fixture = await launchVerificationServer();
    const remote = { "x-forwarded-for": "198.51.100.31", "x-forwarded-proto": "https" };
    const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${fixture.info.url}${path}`, {
        method, headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, body: await response.json() as any };
    };
    /** The admin mints a code labelled for someone; the phone redeems it, naming only its own device. */
    const pair = async (label: string | undefined, device: string, scopes = ["client"]) => {
      const opened = await api("POST", "/api/auth/pairing", { scopes, ...(label === undefined ? {} : { label }) });
      const paired = await api("POST", "/api/auth/pair", { code: opened.body.code, label: device, platform: "ios" }, remote);
      expect(paired.status).toBe(200);
      return { headers: { ...remote, authorization: `Bearer ${paired.body.token}` }, session: paired.body.session };
    };
    try {
      expect((await api("PUT", "/api/config", { profile: { name: "Ada Lovelace" } })).status).toBe(200);
      const jessica = await pair("Jessica", "iPhone");
      // The session keeps the device's own label, so it still reads as a phone.
      expect(jessica.session.label).toBe("iPhone");
      expect(jessica.session.deviceKind).toBe("phone");
      expect((await api("GET", "/api/me", undefined, jessica.headers)).body).toEqual({ displayName: "Jessica", shownAs: "Jessica" });

      // The person may still rename themselves, and clearing it falls back to the device's own label.
      expect((await api("PUT", "/api/me", { displayName: " Jessica Alba " }, jessica.headers)).body).toEqual({ displayName: "Jessica Alba", shownAs: "Jessica Alba" });
      expect((await api("PUT", "/api/me", { displayName: "" }, jessica.headers)).body).toEqual({ displayName: "", shownAs: "iPhone" });

      // A code with no label, or one that would not be accepted as a name, seeds nothing.
      const unnamed = await pair(undefined, "iPhone");
      expect((await api("GET", "/api/me", undefined, unnamed.headers)).body).toEqual({ displayName: "", shownAs: "iPhone" });
      const control = await pair("Jessica\u0007", "iPhone");
      expect((await api("GET", "/api/me", undefined, control.headers)).body).toEqual({ displayName: "", shownAs: "iPhone" });

      // An admin's own device is named by the server profile, never by a code's label.
      const owner = await pair("Jessica", "iPhone", ["admin", "client"]);
      expect((await api("GET", "/api/me", undefined, owner.headers)).body).toEqual({ displayName: "", shownAs: "Ada Lovelace" });

      const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, "person-names.json"), "utf8")) as { names: Record<string, string> };
      // Only Jessica's own choice ever reached the file, and clearing it left none.
      expect(Object.values(saved.names)).toEqual([]);
    } finally {
      await fixture.close();
    }
  }, 60_000);
});
