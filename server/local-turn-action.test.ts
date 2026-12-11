import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { LOCAL_TURN_ACTION_PATH } from "./drivers/agents-client.ts";
import {
  bindLocalActionTurn, handleLocalActionPost, parseLocalActionRequest,
  type LocalActionBinding, type LocalActionRun, type LocalActionTurnSource,
} from "./local-turn-action.ts";
import { ProviderTurnGenerationRegistry } from "./turn-dispatch-guard.ts";

function fixture() {
  const turns = new ProviderTurnGenerationRegistry();
  const current = new Map([["office-thread", "generation-1"]]);
  const children = new Map<string, NonNullable<ReturnType<LocalActionTurnSource["child"]>>>([
    ["running-child", { id: "running-child", parentId: "parent", status: "running" }],
    ["ended-child", { id: "ended-child", parentId: "parent", status: "done" }],
    ["root", { id: "root", status: "running", botId: "bot", threadId: "office-thread" }],
    ["foreign-root", { id: "foreign-root", status: "running", botId: "other", threadId: "office-thread" }],
    ["ended-root", { id: "ended-root", status: "done", botId: "bot", threadId: "office-thread" }],
  ]);
  const source: LocalActionTurnSource = {
    activeGeneration: (thread) => current.get(thread),
    providerTurn: (thread, generation) => turns.uniqueTurn(thread, generation),
    nativeTurnIsRunning: () => true,
    child: (id) => children.get(id),
  };
  return { current, source, turns };
}

const route = { botId: "bot", threadId: "office-thread", generation: "generation-1" };

describe("local action native turn binding", () => {
  it("requires one registration for the active generation and refuses after replacement", () => {
    const { current, source, turns } = fixture();
    expect(bindLocalActionTurn(route, source)).toEqual({ kind: "refused", reason: "provider_turn_unbound" });
    turns.bind(route.threadId, route.generation, "provider-1");
    turns.bind(route.threadId, route.generation, "provider-2");
    expect(bindLocalActionTurn(route, source)).toEqual({ kind: "refused", reason: "provider_turn_unbound" });
    turns.complete(route.threadId, "provider-2");
    expect(bindLocalActionTurn(route, source)).toEqual({
      kind: "bound",
      turn: {
        bot_id: "bot", thread_id: "office-thread", generation: "generation-1",
        provider_turn_id: "provider-1", native_handoff_id: null,
      },
    });
    current.set(route.threadId, "generation-2");
    expect(bindLocalActionTurn(route, source)).toEqual({ kind: "refused", reason: "inactive_turn" });
    current.delete(route.threadId);
    expect(bindLocalActionTurn(route, source)).toEqual({ kind: "refused", reason: "inactive_turn" });
  });

  it("refuses a registered dispatch before the native turn is acknowledged and after it stops", () => {
    const { source, turns } = fixture();
    turns.bind(route.threadId, route.generation, "provider-1");
    let acknowledged = "";
    const exact = { ...source, nativeTurnIsRunning: (providerTurnId: string) => providerTurnId === acknowledged };
    expect(bindLocalActionTurn(route, exact)).toEqual({ kind: "refused", reason: "provider_turn_unbound" });
    acknowledged = "other-turn";
    expect(bindLocalActionTurn(route, exact)).toEqual({ kind: "refused", reason: "provider_turn_unbound" });
    acknowledged = "provider-1";
    expect(bindLocalActionTurn(route, exact)).toMatchObject({ kind: "bound" });
    acknowledged = "";
    expect(bindLocalActionTurn(route, exact)).toEqual({ kind: "refused", reason: "provider_turn_unbound" });
  });

  it("binds only an exact running child and never downgrades missing or conflicting evidence to a root turn", () => {
    const { source, turns } = fixture();
    turns.bind(route.threadId, route.generation, "provider");
    for (const handoff of [
      { roomHandoffId: "running-child" },
      { coordinatedHandoffId: "running-child" },
      { roomHandoffId: "running-child", coordinatedHandoffId: "running-child" },
    ]) {
      expect(bindLocalActionTurn({ ...route, ...handoff }, source)).toMatchObject({
        kind: "bound", turn: { native_handoff_id: "running-child" },
      });
    }
    for (const roomHandoffId of ["missing", "ended-child", "root"]) {
      expect(bindLocalActionTurn({ ...route, roomHandoffId }, source)).toEqual({
        kind: "refused", reason: "handoff_unbound",
      });
    }
    expect(bindLocalActionTurn({ ...route, coordinatedHandoffId: "root" }, source))
      .toMatchObject({ kind: "bound", turn: { native_handoff_id: null } });
    for (const coordinatedHandoffId of ["foreign-root", "ended-root", "missing"]) {
      expect(bindLocalActionTurn({ ...route, coordinatedHandoffId }, source))
        .toEqual({ kind: "refused", reason: "handoff_unbound" });
    }
    expect(bindLocalActionTurn({ ...route, roomHandoffId: "running-child", coordinatedHandoffId: "root" }, source))
      .toEqual({ kind: "refused", reason: "handoff_conflict" });
    expect(bindLocalActionTurn({ ...route, roomHandoffId: "wrong" }, {
      ...source, child: () => ({ id: "running-child", parentId: "parent", status: "running" }),
    })).toEqual({ kind: "refused", reason: "handoff_unbound" });
  });
});

describe("local action POST body", () => {
  it("accepts only an opaque JSON object under the payload key", () => {
    const body = Buffer.from('{"payload":{"name":"a: \\"quoted\\" string","nested":[{"name":"ok"},{"name":"other"}]}}');
    expect(parseLocalActionRequest(body)).toEqual({
      kind: "accepted",
      payload: { name: 'a: "quoted" string', nested: [{ name: "ok" }, { name: "other" }] },
    });
  });

  it("refuses malformed, colliding, extra and non-object input without accepting caller identity", () => {
    for (const body of [
      "", "{}", '{"payload":null}', '{"payload":[]}', '{"payload":{"x":1},"bot_id":"bot"}',
      '{"payload":{"x":1},"payload":{"x":2}}', '{"payload":{"nested":[{"x":1,"\\u0078":2}]}}',
      '{"payload":{"x":1}} true', '{"payload":{"x":}}',
    ]) {
      expect(parseLocalActionRequest(Buffer.from(body))).toEqual({
        kind: "refused", status: 400, error: "invalid_request",
      });
    }
    expect(parseLocalActionRequest(Buffer.from([123, 34, 255, 34, 58, 123, 125, 125])))
      .toEqual({ kind: "refused", status: 400, error: "invalid_request" });
  });

  it("enforces the payload limit in UTF-8 bytes", () => {
    function body(value: string) {
      return Buffer.from(JSON.stringify({ payload: { value } }));
    }
    const atLimit = "é".repeat(4090);
    expect(Buffer.byteLength(JSON.stringify({ value: atLimit }))).toBe(8192);
    expect(parseLocalActionRequest(body(atLimit))).toMatchObject({ kind: "accepted" });
    expect(parseLocalActionRequest(body(`${atLimit}é`))).toEqual({
      kind: "refused", status: 413, error: "request_too_large",
    });
    expect(parseLocalActionRequest(Buffer.from(`{"payload":{${" ".repeat(8191)}}}`))).toEqual({
      kind: "refused", status: 413, error: "request_too_large",
    });
    expect(parseLocalActionRequest(Buffer.alloc(20_000, 32))).toEqual({
      kind: "refused", status: 413, error: "request_too_large",
    });
  });
});

async function withLocalAction(
  bind: () => LocalActionBinding,
  run: LocalActionRun,
  test: (url: string) => Promise<void>,
) {
  expect(handleLocalActionPost).toBeTypeOf("function");
  const server = createServer((req, res) => { void handleLocalActionPost(req, res, bind, run); });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (typeof address === "object" && address) resolve(address.port);
        else reject(new Error("fixture missing loopback address"));
      });
    });
    await test(`http://127.0.0.1:${port}${LOCAL_TURN_ACTION_PATH}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe("local action POST transport", () => {
  const turn = {
    bot_id: "qa", thread_id: "office", generation: "original", provider_turn_id: "provider",
    native_handoff_id: "assignment",
  };
  const post = (url: string, body = '{"payload":{"hello":"fixture"}}') => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  });

  it("runs a settled-callback root and refuses ended, missing or conflicting child handoffs over HTTP", async () => {
    const { source, turns } = fixture();
    turns.bind(route.threadId, route.generation, "provider-1");
    let binding: Parameters<typeof bindLocalActionTurn>[0] = { ...route, coordinatedHandoffId: route.generation };
    const launched: Array<string | null> = [];
    await withLocalAction(
      () => bindLocalActionTurn(binding, source),
      async ({ turn: subject }) => {
        launched.push(subject.native_handoff_id);
        return { outcome: "completed", result: {} };
      },
      async (url) => {
        expect((await post(url)).status).toBe(200);
        binding = { ...route, coordinatedHandoffId: "root" };
        expect((await post(url)).status).toBe(200);
        for (const coordinatedHandoffId of ["ended-child", "missing-child", "foreign-root", "ended-root"]) {
          binding = { ...route, coordinatedHandoffId, roomHandoffId: undefined };
          const response = await post(url);
          expect(response.status).toBe(409);
          expect(await response.json()).toEqual({ error: "handoff_unbound" });
        }
        binding = { ...route, coordinatedHandoffId: "ended-child", roomHandoffId: "running-child" };
        const response = await post(url);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "handoff_conflict" });
      },
    );
    expect(launched).toEqual([null, null]);
  });

  it("returns precise malformed, oversize and pre-launch conflict responses without invoking the helper", async () => {
    const refused = ["provider_turn_unbound", "handoff_conflict", "handoff_unbound", "inactive_turn"] as const;
    let index = 0;
    let launched = 0;
    await withLocalAction(
      () => ({ kind: "refused", reason: refused[index] }),
      async () => { launched++; return { outcome: "unknown" }; },
      async (url) => {
        expect((await fetch(url)).status).toBe(405);
        expect((await post(url, '{"payload":[] }')).status).toBe(400);
        expect((await post(url, " ".repeat(9000))).status).toBe(413);
        for (index = 0; index < refused.length; index++) {
          const response = await post(url);
          expect(response.status).toBe(409);
          expect(await response.json()).toEqual({ error: refused[index] });
        }
      },
    );
    expect(launched).toBe(0);
  });

  it("spends one recheck against the original native tuple and reports a lost outcome without retry", async () => {
    let observed = turn;
    const argumentsSeen: unknown[] = [];
    await withLocalAction(
      () => ({ kind: "bound", turn: observed }),
      async (invocation) => {
        argumentsSeen.push(invocation.payload);
        if (invocation.payload.replace === true) {
          observed = { ...turn, provider_turn_id: "replacement" };
          expect(invocation.recheck()).toBe(false);
          observed = turn;
          expect(invocation.recheck()).toBe(false);
          throw new Error("internal failure details must not be sent");
        }
        expect(invocation.recheck()).toBe(true);
        expect(invocation.recheck()).toBe(false);
        return { outcome: "completed", result: { observation: "benign" } };
      },
      async (url) => {
        const completed = await post(url);
        expect(completed.status).toBe(200);
        expect(await completed.json()).toEqual({ outcome: "completed", result: { observation: "benign" } });
        const unknown = await post(url, '{"payload":{"replace":true}}');
        expect(unknown.status).toBe(200);
        expect(await unknown.json()).toEqual({ outcome: "unknown" });
      },
    );
    expect(argumentsSeen).toEqual([{ hello: "fixture" }, { replace: true }]);
  });
});
