import { request, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLanShare, type LanShare } from "./lan-share.ts";
import { isProxied, resolveRequestAuth } from "./request-auth.ts";
import { createShareComputerRoutes, linkOrigin, shareAddresses, type ShareAddress, type ShareComputerDeps } from "./routes/share-computer.ts";
import { createOwnHome, ownServerOwner } from "./own-home.ts";
import { PAIRING_CODE_TTL_MS, SessionRegistry } from "./sessions.ts";

let dir: string;
let clock: number;
let sessions: SessionRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-share-"));
  clock = 1_700_000_000_000;
  sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a link made for the home network", () => {
  it("keeps the home network shared while it is open, then while the device it paired can sign in", () => {
    expect(sessions.homeAddresses()).toEqual([]);
    const opened = sessions.openPairing({ homeAddress: "192.168.1.23", audience: "own" });
    expect(sessions.homeAddresses()).toEqual(["192.168.1.23"]);
    expect(sessions.openPairings()[0]).toMatchObject({ reach: "lan", audience: "own" });
    const paired = sessions.exchange({ code: opened.code, label: "MausBot on Mac", source: "192.168.1.30" });
    if (!paired.ok) throw new Error("pairing failed");
    expect(paired.session).toMatchObject({ reach: "lan", audience: "own" });
    expect(sessions.openPairings()).toEqual([]);
    expect(sessions.homeAddresses()).toEqual(["192.168.1.23"]);
    sessions.revoke(paired.session.id);
    expect(sessions.homeAddresses()).toEqual([]);
  });

  it("closes once an unused link expires", () => {
    sessions.openPairing({ homeAddress: "192.168.1.23" });
    clock += PAIRING_CODE_TTL_MS + 1;
    expect(sessions.homeAddresses()).toEqual([]);
  });

  it("is never opened by a link made for another address", () => {
    const opened = sessions.openPairing({ audience: "guest" });
    sessions.exchange({ code: opened.code, label: "Chrome on Windows", source: "100.80.1.2" });
    expect(sessions.homeAddresses()).toEqual([]);
  });
});

describe("the same device paired again", () => {
  it("ends its previous session and marks the new one, so the list keeps one row", () => {
    const first = sessions.exchange({ code: sessions.openPairing().code, label: "MausBot on Mac", source: "a" });
    if (!first.ok) throw new Error("first pairing failed");
    clock += 60_000;
    const again = sessions.exchange({ code: sessions.openPairing().code, label: "MausBot on Mac", source: "a" });
    if (!again.ok) throw new Error("second pairing failed");
    sessions.pairedAgain(first.session.id, again.session.id);
    const listed = sessions.list();
    expect(listed.map((one) => one.id)).toEqual([again.session.id]);
    expect(listed[0]!.pairedAgainAt).toBe(clock);
    expect(sessions.authenticate(first.token)).toBeNull();
  });

  it("changes nothing when the cookie was already this session's", () => {
    const only = sessions.exchange({ code: sessions.openPairing().code, label: "MausBot on Mac", source: "a" });
    if (!only.ok) throw new Error("pairing failed");
    sessions.pairedAgain(only.session.id, only.session.id);
    expect(sessions.list()).toHaveLength(1);
    expect(sessions.list()[0]!.pairedAgainAt).toBeUndefined();
  });
});

const LISTED: ShareAddress[] = [
  { kind: "tailnet", origin: "http://ada-macbook.tail4c2e.ts.net:8799", open: true },
  { kind: "lan", origin: "http://192.168.1.23:8799", open: false },
];

describe("the address a link names", () => {
  it("takes an address this computer listed, and says which one opens the home network", () => {
    expect(linkOrigin("http://192.168.1.23:8799", LISTED)).toEqual({ origin: "http://192.168.1.23:8799", lan: true });
    expect(linkOrigin("http://ada-macbook.tail4c2e.ts.net:8799/", LISTED)).toEqual({ origin: "http://ada-macbook.tail4c2e.ts.net:8799", lan: false });
  });

  it("takes a typed https address, or http on a private network, never this machine's own or one with more than an origin", () => {
    expect(linkOrigin("https://maus.example.com", LISTED)).toEqual({ origin: "https://maus.example.com", lan: false });
    expect(linkOrigin("http://10.0.0.8:9000", LISTED)).toEqual({ origin: "http://10.0.0.8:9000", lan: false });
    for (const refused of ["http://127.0.0.1:8799", "http://localhost:8799", "http://[::1]:8799", "http://maus.example.com", "https://a@maus.example.com",
      "https://maus.example.com/pair", "https://maus.example.com/?x=1", "ftp://maus.example.com", "not an address", 42, null]) {
      expect(linkOrigin(refused, LISTED)).toBeNull();
    }
  });
});

const deps = (over: Partial<ShareComputerDeps> = {}): ShareComputerDeps => ({
  port: () => 8799, sessions, lan: { sync: async () => {}, state: () => ({ on: false, listening: [], error: null }) },
  tailnetOrigin: () => "http://ada-macbook.tail4c2e.ts.net:8799", lanAddresses: () => ["192.168.1.23"], lanAllowed: true, remoteRefusal: () => null, ...over,
});

describe("where this computer can be reached", () => {
  const req = (headers: Record<string, string> = {}) => ({ headers }) as unknown as IncomingMessage;

  it("lists the private network first, then the home network; only this computer's own app may open the home network", () => {
    const owner = shareAddresses(deps(), req(), { kind: "loopback", scopes: ["admin", "client"] });
    expect(owner.addresses.map((address) => address.kind)).toEqual(["tailnet", "lan"]);
    expect(owner.lanAllowed).toBe(true);
    const paired = shareAddresses(deps(), req(), { kind: "session", via: "cookie", scopes: ["admin", "client"], session: {} as never });
    expect(paired.lanAllowed).toBe(false);
    const service = shareAddresses(deps(), req(), { kind: "loopback", scopes: ["admin", "client"], trust: "service" });
    expect(service.lanAllowed).toBe(false);
  });

  it("never lets a phone the companion forwards as loopback open the home network", () => {
    expect(shareAddresses(deps(), req(), { kind: "loopback", scopes: ["admin", "client"], companionDevice: "iphone" }).lanAllowed).toBe(false);
    expect(shareAddresses(deps(), req({ "x-openmausbot-companion": "1" }), { kind: "loopback", scopes: ["admin", "client"] }).lanAllowed).toBe(false);
  });

  it("lists no home network address on a Cloud or a team", () => {
    expect(shareAddresses(deps({ lanAllowed: false }), req(), { kind: "loopback", scopes: ["admin", "client"] }).addresses.map((address) => address.kind)).toEqual(["tailnet"]);
  });

  it("refuses a link from a loopback caller without the desktop's own token, so a bot's shell can't make one", () => {
    const shell = { method: "POST", url: "/api/share/link", headers: { host: "127.0.0.1:8799" }, socket: { remoteAddress: "127.0.0.1", remoteFamily: "IPv4" } } as unknown as IncomingMessage;
    const gate = resolveRequestAuth(shell, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL("http://127.0.0.1:8799/api/share/link"), loopbackMutationToken: "t".repeat(43) });
    expect(gate.auth).toBeNull();
    expect(gate.status).toBe(403);
  });
});

describe("the home network listener", () => {
  let share: LanShare | null = null;
  let wanted = false;
  afterEach(async () => { await share?.close(); share = null; wanted = false; });

  const ask = (port: number, host: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const call = request({ host: "127.0.0.1", port, headers: { host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    call.on("error", reject);
    call.end();
  });

  const free = async () => {
    const { createServer } = await import("node:net");
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  };

  it("opens only while wanted and answers only its own address", async () => {
    const port = await free();
    let handled = 0;
    share = createLanShare({
      port: () => port, wanted: () => (wanted ? ["127.0.0.1"] : []), addresses: () => ["127.0.0.1"], attach: (_server: Server) => {},
      handle: async (_req, res) => { handled++; res.end("handled"); },
    });
    await share.start();
    await expect(ask(port, `127.0.0.1:${port}`)).rejects.toThrow();
    wanted = true;
    await share.sync();
    expect(share.state()).toMatchObject({ on: true, listening: ["127.0.0.1"] });
    expect(await ask(port, "evil.example:80")).toMatchObject({ status: 421 });
    expect(await ask(port, `127.0.0.1:${port}`)).toMatchObject({ status: 200, body: "handled" });
    wanted = false;
    await share.sync();
    expect(share.state().listening).toEqual([]);
    await expect(ask(port, `127.0.0.1:${port}`)).rejects.toThrow();
    expect(handled).toBe(1);
  });

  it("answers nothing on a network this computer isn't on any more", async () => {
    const port = await free();
    share = createLanShare({ port: () => port, wanted: () => ["192.168.77.9"], addresses: () => ["127.0.0.1"], attach: (_server: Server) => {}, handle: async (_req, res) => { res.end(); } });
    await share.start();
    expect(share.state()).toMatchObject({ on: true, listening: [] });
    await expect(ask(port, `127.0.0.1:${port}`)).rejects.toThrow();
  });

  it("logs an error once while it lasts, and again when it changes or returns after a recovery", async () => {
    const port = await free();
    const away = "this computer isn't on that home network now";
    // TEST-NET-1 (RFC 5737): no computer has this address, so listening on it always fails.
    const unbindable = "192.0.2.1";
    const lines: string[] = [];
    let here: string[] = [];
    share = createLanShare({
      port: () => port, wanted: () => ["127.0.0.1", unbindable], addresses: () => here, attach: (_server: Server) => {},
      handle: async (_req, res) => { res.end(); }, log: (line) => lines.push(line),
    });
    const syncs = async (addresses: string[]) => {
      here = addresses;
      lines.length = 0;
      for (let i = 0; i < 3; i++) await share!.sync();
      return [...lines];
    };
    await share.start();
    expect(lines).toEqual([`home network: ${away}`]);
    expect(await syncs([])).toEqual([]);
    expect(share.state().error).toBe(away);
    const refused = `could not listen on the home network (${unbindable}: EADDRNOTAVAIL)`;
    expect(await syncs([unbindable])).toEqual([`home network: ${refused}`]);
    expect(share.state().error).toBe(refused);
    expect(await syncs(["127.0.0.1"])).toEqual([`home network: listening on 127.0.0.1:${port}`]);
    expect(share.state().error).toBeNull();
    expect(await syncs([])).toEqual([`home network: ${away}`]);
    expect(share.state().error).toBe(away);
  });

  it("gives a request from another device on the home network no owner trust, whatever Host it sends", () => {
    for (const host of ["192.168.1.23:8799", "127.0.0.1:8799", "localhost:8799"]) {
      const req = { method: "GET", url: "/api/config", headers: { host }, socket: { remoteAddress: "192.168.1.30", remoteFamily: "IPv4" } } as unknown as IncomingMessage;
      expect(isProxied(req)).toBe(true);
      const gate = resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL("http://x/api/config") });
      expect(gate.auth?.kind).not.toBe("loopback");
    }
  });
});

describe("who a link is for", () => {
  const make = async (body: Record<string, unknown>) => {
    let answer: { status: number; body: any } | null = null;
    const route = createShareComputerRoutes(deps());
    await route({
      req: { headers: {} } as never, res: {} as never, url: new URL("http://127.0.0.1/api/share/link"), path: "/api/share/link", method: "POST",
      auth: { kind: "loopback", scopes: ["admin", "client"] }, readBody: (async () => body) as never,
      json: ((_res: unknown, status: number, sent: unknown) => { answer = { status, body: sent }; }) as never,
    });
    return answer!;
  };
  const signIn = (link: string) => {
    const paired = sessions.exchange({ code: link.split("code=")[1]!, label: "Someone’s laptop", source: "192.168.1.30" });
    if (!paired.ok) throw new Error("pairing failed");
    return paired.session;
  };
  const facts = () => ({ managed: false, shared: false, guests: sessions.hasGuests(), admins: [] });
  const asSession = (session: { id: string; scopes: string[] }) => ({ kind: "session" as const, via: "cookie" as const, scopes: session.scopes as never, session: { id: session.id } as never });
  const owns = (session: { id: string; scopes: string[] }) => ownServerOwner(facts(), asSession(session));

  it("gives someone else chat and approvals only, whatever access is asked, and never ownership", async () => {
    const made = await make({ address: "http://192.168.1.23:8799", audience: "guest", scope: "full" });
    expect(made.status).toBe(200);
    const friend = signIn(made.body.link);
    expect(friend).toMatchObject({ scopes: ["client"], audience: "guest" });
    expect(owns(friend)).toBe(false);
  });

  it("keeps the owner the owner with a friend paired, but takes no moves or lending while a friend can sign in", async () => {
    const mine = signIn((await make({ address: "http://192.168.1.23:8799", audience: "own" })).body.link);
    expect(mine.scopes).toEqual(["admin", "client"]);
    const home = createOwnHome({ dataDir: dir, facts });
    expect(owns(mine)).toBe(true);
    expect(home.takesMove()).toBe(true);
    const friend = signIn((await make({ address: "http://192.168.1.23:8799", audience: "guest" })).body.link);
    expect(sessions.hasGuests()).toBe(true);
    expect(home.owner(asSession(mine)), "the owner's own computer still links bots, moves them and reads its places").toBe(true);
    expect(home.ownServer(), "who owns it doesn't change").not.toBeNull();
    expect(home.owner(asSession(friend))).toBe(false);
    expect(home.takesMove(), "no computer adopts it as a single-owner home, and none is lent to it, while a friend's turns run here").toBe(false);
    sessions.revoke(friend.id);
    expect(home.takesMove()).toBe(true);
  });

  it("treats a link that doesn't say who it is for as someone else's", async () => {
    expect(signIn((await make({ address: "http://192.168.1.23:8799" })).body.link)).toMatchObject({ scopes: ["client"], audience: "guest" });
  });
});
