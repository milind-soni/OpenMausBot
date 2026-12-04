import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { NetworkConnectorStore, NetworkLinks, networkSitesPrompt, readSites } from "./network-connectors.ts";
import { createNetworkConnectorRoutes } from "./routes/network-connectors.ts";
import { PASS, type RouteContext } from "./routes/pass.ts";
import { createUpgrades } from "./routes/upgrades.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fresh = (now = () => 1_000_000) => {
  const dir = mkdtempSync(join(tmpdir(), "omb-net-store-"));
  dirs.push(dir);
  return { store: new NetworkConnectorStore(join(dir, "network-connectors.json"), now), file: join(dir, "network-connectors.json") };
};

it("keeps a one-time code and the secret only as hashes, in a file only this server reads", () => {
  const { store, file } = fresh();
  const { connector, code } = store.create("Head office", ["snipeit.corp:443"], "owner@acme.test");
  const enrolled = store.enrol(code)!;
  const raw = JSON.stringify(store.list());
  expect(raw).not.toContain(code);
  expect(raw).not.toContain(enrolled.secret);
  expect(store.verify(connector.id, enrolled.secret)?.name).toBe("Head office");
  expect(store.verify(connector.id, "x".repeat(43))).toBeNull();
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  // Read back from disk, it still verifies.
  expect(new NetworkConnectorStore(file).verify(connector.id, enrolled.secret)).not.toBeNull();
});

it("takes a code once and never after it expires, however many wrong ones were tried", () => {
  let now = 1_000_000;
  const { store } = fresh(() => now);
  const first = store.create("Head office", ["snipeit.corp:443"], "owner@acme.test");
  expect(store.enrol(first.code)).not.toBeNull();
  expect(store.enrol(first.code)).toBeNull();
  const late = store.create("Warehouse", ["wms.corp:443"], "owner@acme.test");
  now += 31 * 60_000;
  expect(store.enrol(late.code)).toBeNull();
  const good = store.create("Branch", ["branch.corp:443"], "owner@acme.test");
  for (let i = 0; i < 50; i++) expect(store.enrol(`ncc_${"a".repeat(27)}${i}`)).toBeNull();
  expect(store.enrol(good.code), "junk codes never lock anyone out").not.toBeNull();
});

it("a new code for a connector ends its old secret, and removing one forgets it", () => {
  const { store } = fresh();
  const { connector, code } = store.create("Head office", ["snipeit.corp:443"], "owner@acme.test");
  const old = store.enrol(code)!;
  store.renew(connector.id);
  expect(store.verify(connector.id, old.secret)).toBeNull();
  expect(store.remove(connector.id)).toBe(true);
  expect(store.list()).toEqual([]);
});

it("reads sites as typed, refusing the first that isn't one", () => {
  expect(readSites(["SnipeIT.corp:443", "snipeit.corp:443", "10.1.2.0/24:443"])).toEqual({ sites: ["snipeit.corp:443", "10.1.2.0/24:443"] });
  expect(readSites(["snipeit.corp:443", "https://help.corp"])).toEqual({ bad: "https://help.corp" });
  expect(readSites([])).toEqual({ bad: "" });
});

it("routes only an enrolled connector's listed sites, and tells bots which sites they reach", () => {
  const { store } = fresh();
  const pending = store.create("Warehouse", ["wms.corp:443"], "owner@acme.test");
  const office = store.create("Head office", ["snipeit.corp:443", "*.help.corp:443"], "owner@acme.test");
  store.enrol(office.code);
  const links = new NetworkLinks({ connectors: () => store.list() });
  expect(links.route({ host: "snipeit.corp", port: 443 })?.name).toBe("Head office");
  expect(links.route({ host: "desk.help.corp", port: 443 })?.name).toBe("Head office");
  expect(links.route({ host: "snipeit.corp", port: 80 })).toBeNull();
  expect(links.route({ host: "wms.corp", port: 443 })?.name, "listed but not enrolled yet: still the team's, never the internet's").toBe("Warehouse");
  expect(links.route({ host: "github.com", port: 443 })).toBeNull();
  expect(networkSitesPrompt(store.list())).toContain('snipeit.corp:443, *.help.corp:443 (through "Head office")');
  expect(networkSitesPrompt(store.list()), "no link state in the instructions").not.toMatch(/offline now|, online\)/);
  expect(networkSitesPrompt([pending.connector])).toBe("");
  links.close();
});

it("lets only the team's owner or an admin list, add and remove connectors, and shows the install command once", async () => {
  const { store } = fresh();
  const links = new NetworkLinks({ connectors: () => store.list() });
  const { routes } = createNetworkConnectorRoutes({ on: () => true, store, links, upgrades: createUpgrades(), script: async () => "", origin: () => "https://acme.cloud.example", power: () => null, actor: () => "owner@acme.test" });
  const call = async (method: string, path: string, body: unknown, admin: boolean) => {
    let answer: { status: number; body: any } | null = null;
    const ctx = {
      req: {} as never, res: {} as never, url: new URL(`https://x${path}`), path, method,
      auth: { kind: "session", scopes: admin ? ["admin", "client"] : ["client"] } as never,
      json: ((_res: unknown, status: number, value: unknown) => { answer = { status, body: value }; }) as never,
      readBody: (async () => body) as never,
    } satisfies RouteContext;
    const passed = await routes(ctx);
    return passed === PASS ? "pass" : answer!;
  };
  expect(await call("GET", "/api/network-connectors", null, false)).toMatchObject({ status: 403 });
  expect(await call("POST", "/api/network-connectors", { name: "Head office", sites: ["snipeit.corp"] }, true)).toMatchObject({ status: 400, body: { error: expect.stringContaining('"snipeit.corp" isn\'t a site') } });
  const made = await call("POST", "/api/network-connectors", { name: "Head office", sites: ["snipeit.corp:443"] }, true) as { status: number; body: any };
  expect(made.status).toBe(201);
  expect(made.body.install.run).toMatch(/^node network-connector\.mjs --cloud https:\/\/acme\.cloud\.example --code ncc_[\w-]+$/);
  expect(made.body.install.download).toBe("https://acme.cloud.example/network-connector.mjs");
  const listed = await call("GET", "/api/network-connectors", null, true) as { body: any };
  expect(listed.body.connectors).toEqual([expect.objectContaining({ name: "Head office", sites: ["snipeit.corp:443"], enrolled: false, online: false })]);
  expect(JSON.stringify(listed.body)).not.toContain(made.body.install.code);
  expect(await call("DELETE", `/api/network-connectors/${made.body.connector.id}`, null, true)).toMatchObject({ status: 200 });
  expect(store.list()).toEqual([]);
  links.close();
});
