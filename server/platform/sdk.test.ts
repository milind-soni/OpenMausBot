import { getEventListeners } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAdminClient, createMonitorClient, createPlatformClient, createSessionClient, createWorkflowWorker, type Change } from "../../packages/mausbot-sdk/src/index.ts";

const endpoint = "https://bots.example/hooks/platform/v1/sales";
const change = (cursor: number, status: Change["status"]) => ({ cursor, runId: "run", status, at: 1 });
const news = (...events: Change[]) => () => Response.json({ events });
const refused = (status: number, error: string, retryAfter?: string) => () =>
  Response.json({ error }, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });
const proxyError = () => new Response("<h1>502 Bad Gateway</h1>", { status: 502 });
const unreachable = () => { throw new TypeError("fetch failed"); };
const timedOut = () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A server that gives these answers in turn, the last one for good, and says when it was asked, in seconds. */
function server(...answers: (() => Response)[]) {
  const from = Date.now(), asked: number[] = [], paths: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    asked.push((Date.now() - from) / 1000);
    paths.push(String(url).slice(endpoint.length));
    return (answers.length > 1 ? answers.shift()! : answers[0]!)();
  };
  return { asked, paths, client: createPlatformClient({ endpoint, token: "omp_key", tenant: "north", fetch }) };
}

/** What a watch told, and how it ended. */
function follow(client: ReturnType<typeof server>["client"], signal?: AbortSignal) {
  const told: Change["status"][] = [];
  let end: unknown = "open";
  void (async () => {
    for await (const { status } of client.watch(0, { signal })) told.push(status);
  })().then(() => { end = "over"; }, error => { end = error; });
  return { told, end: () => end };
}

it("goes on watching without a place, and asks every five seconds even when an older server says a minute", async () => {
  const full = refused(429, "watch_limit", "60");
  const { client, asked, paths } = server(full, full, news(change(1, "running")), full, news(change(2, "completed")), refused(401, "unauthorized"));
  const page = follow(client);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(page.told).toEqual(["running", "completed"]);
  expect(asked).toEqual([0, 5, 10, 10, 15, 15]);
  expect(paths.at(-1)).toBe("/events?after=2&wait=20");
  expect(page.end()).toMatchObject({ status: 401, code: "unauthorized" });
});

it("waits for a place for as long as it takes, and leaves nothing behind for each time it asked", async () => {
  const leave = new AbortController(), { client, asked } = server(refused(429, "watch_limit", "5"));
  const page = follow(client, leave.signal);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(page.end()).toBe("open");
  expect(asked).toHaveLength(721);
  expect(getEventListeners(leave.signal, "abort").length).toBeLessThan(3);
});

it("counts the two minutes from the last answer, however often the server was away before", async () => {
  const minute = refused(429, "request_limit", "60");
  const { client } = server(news(change(1, "running")), minute, news(change(2, "running")), minute, news(change(3, "running")), minute, news(change(4, "completed")), refused(403, "paused"));
  const page = follow(client);
  await vi.advanceTimersByTimeAsync(181_000);
  expect(page.told).toEqual(["running", "running", "running", "completed"]);
});

it("gives an outage two minutes of its own after a time in which the server only had no place", async () => {
  const full = refused(429, "watch_limit", "5");
  const { client } = server(news(change(1, "running")), unreachable, ...Array.from({ length: 30 }, () => full), unreachable, news(change(2, "completed")), refused(403, "paused"));
  const page = follow(client);
  await vi.advanceTimersByTimeAsync(160_000);
  expect(page.told).toEqual(["running", "completed"]);
  const late = server(full, unreachable, news(change(1, "running")), full), newcomer = follow(late.client);
  await vi.advanceTimersByTimeAsync(10_000);
  expect([newcomer.told, newcomer.end()]).toEqual([["running"], "open"]);
});

it("says in words that a customer is paused", async () => {
  const { client } = server(refused(403, "paused"));
  await expect(client.list()).rejects.toThrow("MausBot 403 (paused): ");
});

it("never asks in a tight loop, even when a proxy says to come back in no time", async () => {
  const { client, asked } = server(news(change(1, "running")), refused(503, "busy", "0"));
  follow(client);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(asked).toHaveLength(12);
});

it("goes on through a server update, from the last change it told", async () => {
  const { client, asked, paths } = server(news(change(7, "running")), refused(503, "unavailable"), unreachable, proxyError, timedOut, refused(403, "unavailable"), refused(429, "request_limit", "60"),
    news(change(8, "completed")), unreachable, news(change(9, "running")), refused(403, "paused"));
  const page = follow(client);
  await vi.advanceTimersByTimeAsync(119_000);
  expect(page.told).toEqual(["running", "completed", "running"]);
  expect(asked).toEqual([0, 0, 1, 3, 7, 15, 25, 85, 85, 86, 86]);
  expect(new Set(paths.slice(1, 8))).toEqual(new Set(["/events?after=7&wait=20"]));
  expect(page.end()).toMatchObject({ status: 403, code: "paused" });
});

it("reports an outage that lasts longer than two minutes, with its last error", async () => {
  const { client, asked } = server(news(change(1, "running")), unreachable, proxyError);
  const page = follow(client);
  await vi.advanceTimersByTimeAsync(110_000);
  expect(page.end()).toBe("open");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(page.end()).toMatchObject({ status: 502, code: "invalid_response" });
  expect(asked.at(-1)).toBeGreaterThan(105);
});

it.each([
  ["a server that can't be reached at first", [unreachable], { message: "fetch failed" }],
  ["a limit at first", [refused(429, "request_limit", "60")], { status: 429, retryAfter: 60 }],
  ["a session that ended", [news(change(1, "running")), refused(401, "unauthorized")], { status: 401 }],
  ["a bot that is gone", [news(change(1, "running")), refused(404, "not_found")], { status: 404 }],
  ["a proxy that asks for an hour", [news(change(1, "running")), refused(429, "slow_down", "3600")], { status: 429, retryAfter: 3600 }],
])("reports %s at once", async (_what, answers, error) => {
  const { client, asked } = server(...answers as (() => Response)[]);
  const page = follow(client);
  await vi.advanceTimersByTimeAsync(0);
  expect(page.end()).toMatchObject(error);
  expect(asked).toHaveLength(answers.length);
});

it("stops watching between changes from the same response when aborted", async () => {
  const leave = new AbortController();
  const { client, asked } = server(news(change(1, "running"), change(2, "completed")));
  const changes = client.watch(0, { signal: leave.signal });
  expect(await changes.next()).toEqual({ done: false, value: change(1, "running") });
  leave.abort();
  expect((await changes.next()).done).toBe(true);
  expect(asked).toHaveLength(1);
});

it("ends at once when it is aborted while the server lets it wait", async () => {
  const leave = new AbortController();
  let asked = 0;
  const fetch = (_url: string | URL | Request, init?: RequestInit) => asked++ ? new Promise<Response>((_, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
  }) : Promise.resolve(news(change(1, "running"))());
  const page = follow(createPlatformClient({ endpoint, token: "omp_key", fetch }), leave.signal);
  await vi.advanceTimersByTimeAsync(3_000);
  leave.abort(new Error("page closed"));
  await vi.advanceTimersByTimeAsync(0);
  expect([page.told, page.end(), asked]).toMatchObject([["running"], { message: "page closed" }, 2]);
});

it("ends at once when it is aborted during a pause", async () => {
  const leave = new AbortController(), { client, asked } = server(refused(429, "watch_limit", "5"));
  const page = follow(client, leave.signal);
  await vi.advanceTimersByTimeAsync(7_000);
  leave.abort(new Error("page closed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(page.end()).toMatchObject({ message: "page closed" });
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked).toHaveLength(2);
});

it("reads how long to wait from a refusal, and nothing from a date", async () => {
  const { client } = server(refused(429, "rate_limited", "12"), refused(429, "rate_limited", "Fri, 01 Jan 2027 00:00:00 GMT"), refused(429, "rate_limited"));
  const errors = [];
  for (let index = 0; index < 3; index++) errors.push(await client.list().catch(error => error.retryAfter));
  expect(errors).toEqual([12, undefined, undefined]);
});

const run = { id: "run", kind: "action", subject: "ann", resource: "order", status: "approved", createdAt: 1, updatedAt: 1, expiresAt: 1, action: { name: "ship", version: "v1", input: {} } };
const claimed = () => Response.json({ acquired: true, run: { ...run, status: "executing" } });
const work = (cursor: number, ...runs: object[]) => () => Response.json({ runs, cursor, tenant: "north", installation: "sales" });

it("keeps a worker running without a place and through an outage, and carries out what was approved meanwhile", async () => {
  const { client, asked, paths } = server(work(1), refused(429, "watch_limit", "60"), unreachable, work(2, run),
    claimed, () => Response.json({ ...run, status: "completed" }), proxyError, work(3), refused(429, "watch_limit", "5"));
  const stop = new AbortController(), execute = vi.fn(async () => ({ outcome: "completed" as const, receipt: "ok" })), report = vi.fn();
  const worker = createWorkflowWorker({ tenant: "north", installation: "sales", client, handlers: new Map([["ship", { authorize: async () => true, execute }]]) });
  let ended = false;
  const running = worker.run(stop.signal, report).then(() => { ended = true; });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(report.mock.calls).toEqual([[{ runId: "run", step: 0, state: "completed" }]]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(asked.slice(0, 8)).toEqual([0, 0, 5, 6, 6, 6, 6, 7]);
  expect(paths.filter(path => path.startsWith("/work")).slice(0, 5)).toEqual(["/work?wait=0", "/work?wait=20&after=1", "/work?wait=20&after=1", "/work?wait=20&after=1", "/work?wait=20&after=2"]);
  expect(ended).toBe(false);
  stop.abort();
  await running;
  expect(ended).toBe(true);
});

it("still ends a worker whose keys were replaced or that belongs to another installation", async () => {
  const start = (...answers: (() => Response)[]) => createWorkflowWorker({ tenant: "north", installation: "sales", handlers: new Map(), client: server(...answers).client })
    .run(new AbortController().signal, () => {});
  await expect(start(work(1), refused(401, "unauthorized"))).rejects.toMatchObject({ status: 401 });
  await expect(start(work(1), () => Response.json({ runs: [], cursor: 1, tenant: "north", installation: "other" }))).rejects.toThrow("Worker installation mismatch");
});

it("stops the step it works on when the worker is told to stop", async () => {
  const stop = new AbortController(), report = vi.fn(), { client } = server(work(1, run), claimed);
  let step: AbortSignal | undefined;
  const execute = ({ signal }: { signal: AbortSignal }) => new Promise<never>(() => { step = signal; });
  const running = createWorkflowWorker({ tenant: "north", installation: "sales", client, handlers: new Map([["ship", { authorize: async () => true, execute }]]) }).run(stop.signal, report);
  await vi.advanceTimersByTimeAsync(0);
  expect(step?.aborted).toBe(false);
  stop.abort();
  await running;
  expect(step?.aborted).toBe(true);
  expect(report).not.toHaveBeenCalled();
});

it("never repeats a broken key in its error, and takes one with a line break at its end", async () => {
  const broken = ["omp_first\nomp_second", "omp_with space", "omp_\u00e4", "\"omp_quoted\""];
  for (const token of broken) {
    for (const create of [createPlatformClient, createSessionClient, createMonitorClient]) {
      expect(() => create({ endpoint, token })).toThrow(expect.objectContaining({ message: expect.not.stringMatching(/omp_|first|second|quoted/) }));
    }
    expect(() => createAdminClient({ endpoint: "https://bots.example", token: token.replaceAll("omp_", "omb_") }))
      .toThrow(expect.objectContaining({ message: expect.not.stringMatching(/omb_|first|second|quoted/) }));
  }
  const sent: (string | null)[] = [];
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("authorization"));
    return Response.json({ runs: [] });
  };
  await createPlatformClient({ endpoint, token: " omp_key\r\n", fetch }).list();
  await createAdminClient({ endpoint: "https://bots.example", token: "\nomb_key\n", fetch }).bots.list().catch(() => undefined);
  expect(sent).toEqual(["Bearer omp_key", "Bearer omb_key"]);
});
