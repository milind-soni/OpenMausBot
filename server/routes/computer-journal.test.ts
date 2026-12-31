import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { JournalEntry } from "../saved-steps/driver-wire.ts";
import type { JournalCapability, JournalScope } from "../saved-steps/journal.ts";
import { COMPUTER_JOURNAL_PATH } from "../saved-steps/journal-tap.ts";
import { createBurgerDesk } from "../skill-burger/desk.ts";
import { createComputerJournalRoutes } from "./computer-journal.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const HOST: JournalCapability = { botId: "b1", threadId: "t1", generation: "g1", kind: "computer" };
const ENTRY: JournalEntry = { tool: "click", arguments: { element: "Save" }, result: { isError: false } };

async function fixture(capability: JournalCapability = HOST, enabled = true, withDesk = false) {
  let currentBody: unknown;
  const recorded: Array<{ scope: JournalScope; entry: JournalEntry }> = [];
  const desk = createBurgerDesk({ enabled: () => true });
  const routes = [createComputerJournalRoutes({
    capability,
    enabled: () => enabled,
    readBody: async () => currentBody,
    record: (scope, entry) => void recorded.push({ scope, entry }),
    ...(withDesk ? { desk } : {}),
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) {
      json(res, 404, { from: "no route" });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (body: unknown, method = "POST", path = COMPUTER_JOURNAL_PATH) => {
    currentBody = body;
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { recorded, send, desk };
}

describe(`POST ${COMPUTER_JOURNAL_PATH}`, () => {
  it("records a host turn's entry", async () => {
    const { recorded, send } = await fixture();
    expect(await send({ ...ENTRY, botId: "someone-else", threadId: "t9" })).toEqual({ status: 200, body: { ok: true } });
    expect(recorded).toEqual([{ scope: { botId: "b1", threadId: "t1", generation: "g1" }, entry: ENTRY }]);
  });

  it("drops an entry whose call was sent in an earlier turn", async () => {
    const { recorded, send, desk } = await fixture({ ...HOST, turnStartedAt: 100 }, true, true);
    expect(await send(ENTRY, "POST", `${COMPUTER_JOURNAL_PATH}?arrived=99`)).toEqual({ status: 200, body: { ok: true, recorded: false } });
    expect(recorded).toEqual([]);
    expect(await send(ENTRY, "POST", `${COMPUTER_JOURNAL_PATH}?arrived=101`)).toEqual({ status: 200, body: { ok: true } });
    expect(await send(ENTRY)).toEqual({ status: 200, body: { ok: true } });
    expect(recorded).toHaveLength(2);
    desk.settled("t1", "ask", new Set(["g1"]));
    expect(desk.snapshot("t1")?.calls).toHaveLength(2);
  });

  it("drops entries while saved steps are off", async () => {
    const { recorded, send } = await fixture(HOST, false);
    expect(await send(ENTRY)).toEqual({ status: 200, body: { ok: true, recorded: false } });
    expect(recorded).toEqual([]);
  });

  it("refuses a Local VM or cloud turn with 403", async () => {
    for (const capability of [{ ...HOST, localVmTarget: {} }, { ...HOST, boxId: null }, { ...HOST, boxId: "box1" }, { ...HOST, kind: "browser" }]) {
      const { recorded, send } = await fixture(capability);
      expect((await send(ENTRY)).status).toBe(403);
      expect(recorded).toEqual([]);
    }
  });

  it("records for the Skill Burger too, and for it alone when the bridge journals only for it", async () => {
    const both = await fixture(HOST, true, true);
    expect((await both.send(ENTRY)).status).toBe(200);
    expect(both.recorded).toHaveLength(1);
    const deskOnly = await fixture(HOST, true, true);
    expect((await deskOnly.send(ENTRY, "POST", `${COMPUTER_JOURNAL_PATH}?for=desk`)).status).toBe(200);
    expect(deskOnly.recorded).toEqual([]);
    const vm = await fixture({ ...HOST, localVmTarget: {} }, false, true);
    expect((await vm.send(ENTRY, "POST", `${COMPUTER_JOURNAL_PATH}?for=desk&place=vm`)).status).toBe(200);
    expect(vm.recorded).toEqual([]);
    for (const { desk } of [both, deskOnly]) desk.gateChecked(HOST);
    vm.desk.gateChecked(HOST);
    both.desk.settled("t1", "ask", new Set(["g1"]));
    deskOnly.desk.settled("t1", "ask", new Set(["g1"]));
    vm.desk.settled("t1", "ask", new Set(["g1"]));
    expect(both.desk.snapshot("t1")).toMatchObject({ complete: true, calls: [{ tool: "click", place: "yourComputer" }] });
    expect(deskOnly.desk.snapshot("t1")).toMatchObject({ complete: true, calls: [{ tool: "click", place: "yourComputer" }] });
    expect(vm.desk.snapshot("t1")).toMatchObject({ complete: true, calls: [{ tool: "click", place: "localVm" }] });
    const cloud = await fixture({ ...HOST, boxId: null }, true, true);
    expect((await cloud.send(ENTRY)).status).toBe(403);
  });

  it("answers 400 to a malformed body", async () => {
    const { recorded, send } = await fixture();
    expect((await send({ tool: "../x", arguments: {}, result: { isError: false } })).status).toBe(400);
    expect((await send({ tool: "click", arguments: {}, result: {} })).status).toBe(400);
    expect(recorded).toEqual([]);
  });

  it("keeps saved steps' replies while they are off, even with the Skill Burger listening", async () => {
    const { recorded, send, desk } = await fixture(HOST, false, true);
    expect(await send(ENTRY)).toEqual({ status: 200, body: { ok: true, recorded: false } });
    expect(await send({ tool: "../x", arguments: {}, result: { isError: false } })).toEqual({ status: 200, body: { ok: true, recorded: false } });
    expect(recorded).toEqual([]);
    desk.gateChecked(HOST);
    desk.settled("t1", "ask", new Set(["g1"]));
    expect(desk.snapshot("t1")).toMatchObject({ calls: [{ tool: "click" }] });
  });

  it("passes other paths and methods", async () => {
    const { recorded, send } = await fixture();
    expect(await send(ENTRY, "POST", "/api/internal/computer/other")).toEqual({ status: 404, body: { from: "no route" } });
    expect(await send(ENTRY, "GET")).toEqual({ status: 404, body: { from: "no route" } });
    expect(recorded).toEqual([]);
  });
});
