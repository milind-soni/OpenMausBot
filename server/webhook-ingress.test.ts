import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  advertisedWebhookBase,
  createTunnelRequestHandler,
  doorBaseUrl,
  listenWebhookIngress,
  MAX_WEBHOOK_BODY_BYTES,
  startWebhookIngress,
  webhookPublicUrlForEdge,
  webhookCredential,
  webhookReach,
  type WebhookIngress,
} from "./webhook-ingress.ts";
import { WebhookManager } from "./webhooks.ts";
import { WorkspaceBackupMaintenance } from "./workspace-backup-maintenance.ts";

let dir: string;
const rawStatus = (baseUrl: string, path: string, method = "GET") => new Promise<number>((resolve, reject) => {
  const sent = request(baseUrl, { path, method }, (response) => {
    response.resume();
    resolve(response.statusCode ?? 0);
  });
  sent.on("error", reject);
  sent.end();
});
let ingress: WebhookIngress;
let endpointId: string;
let secret: string;
let manager: WebhookManager;
const queued: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-webhook-ingress-"));
  manager = new WebhookManager({
    file: join(dir, "webhooks.json"),
    botState: () => "ready",
    enqueue: (input) => {
      queued.push(input);
      return { id: `run-${queued.length}` };
    },
  });
  const created = manager.create({ name: "Build event", prompt: "Review the build", botId: "maus-1" });
  endpointId = created.webhook.endpointId;
  secret = created.secret;
  ingress = await listenWebhookIngress(manager, { port: 0 });
});

afterAll(async () => {
  await new Promise<void>((resolve) => ingress.server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe("webhook-only ingress", () => {
  it("advertises only an edge that carries hook traffic, unless the operator set one", () => {
    expect(webhookPublicUrlForEdge({ edge: true, publicUrl: "https://bots.example.com/" })).toBe("https://bots.example.com");
    expect(webhookPublicUrlForEdge({ edge: false, publicUrl: "https://bots.example.com" })).toBeUndefined();
    expect(webhookPublicUrlForEdge({ configured: "https://hooks.example.com", edge: true, publicUrl: "https://bots.example.com" }))
      .toBe("https://hooks.example.com");
  });

  it("routes only POST hook deliveries through a tunnel edge and keeps every other request on the app", async () => {
    const calls: string[] = [];
    const tunnel = createServer(createTunnelRequestHandler({
      webhook: (_req, res) => {
        calls.push("webhook");
        res.writeHead(202).end("hook");
      },
      app: (_req, res) => {
        calls.push("app");
        res.writeHead(401).end("app");
      },
    }));
    await new Promise<void>((resolve) => tunnel.listen(0, "127.0.0.1", resolve));
    const address = tunnel.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      expect((await fetch(`${base}/hooks/wh_build/secret`, { method: "POST", body: "{}" })).status).toBe(202);
      for (const [method, path] of [
        ["GET", "/hooks/wh_build/secret"],
        ["POST", "/health"],
        ["POST", "/api/bots"],
        ["POST", "/hooks/not-a-webhook/secret"],
        ["POST", "/hooks/wh_build/../api/bots"],
      ] as const) {
        expect((await fetch(`${base}${path}`, { method, body: method === "POST" ? "{}" : undefined })).status).toBe(401);
      }
      expect(calls).toEqual(["webhook", "app", "app", "app", "app", "app"]);
    } finally {
      await new Promise<void>((resolve) => tunnel.close(() => resolve()));
    }
  });

  it("does not record or enqueue incoming webhooks during workspace backup", async () => {
    const gate = new WorkspaceBackupMaintenance();
    const guarded = await listenWebhookIngress(manager, { port: 0, claimRequest: () => gate.request() });
    const before = manager.listAttempts();
    const beforeQueued = queued.length;
    try {
      await gate.run(async () => {
        const response = await fetch(`${guarded.baseUrl}/hooks/${endpointId}/${secret}`, { method: "POST", body: "{}" });
        expect(response.status).toBe(503);
        expect(manager.listAttempts()).toEqual(before);
        expect(queued).toHaveLength(beforeQueued);
      }, { idle: () => true, pause: () => {}, resume: () => {}, flush: async () => {} });
    } finally {
      await new Promise<void>((resolve) => guarded.server.close(() => resolve()));
    }
  });
  it("exposes health but nothing from the main OpenMausBot API", async () => {
    const health = await fetch(`${ingress.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ app: "openmausbot-webhooks", ready: true });
    expect((await fetch(`${ingress.baseUrl}/api/bots`)).status).toBe(404);
  });

  it("accepts capability URLs and deduplicates retries", async () => {
    const credential = webhookCredential(ingress.baseUrl, endpointId, secret);
    const send = () => fetch(credential.url, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "delivery-1", "x-github-event": "push" },
      body: JSON.stringify({ ref: "main", id: "event-in-body" }),
    });
    const first = await send();
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ accepted: true, duplicate: false, runId: "run-1" });
    const retry = await send();
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ accepted: true, duplicate: true, runId: "run-1" });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.prompt).toContain("Event: push");
  });

  it("also accepts a bearer secret without putting it in the URL", async () => {
    const response = await fetch(`${ingress.baseUrl}/hooks/${endpointId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/x-www-form-urlencoded" },
      body: "ticket=42&priority=high",
    });
    expect(response.status).toBe(202);
    expect(queued.at(-1)?.prompt).toContain('"ticket": "42"');
  });

  it("awaits a room delivery and answers 202 only after the post lands; a failing sink is not 2xx", async () => {
    let finish: () => void = () => {};
    let gate = new Promise<void>((resolve) => (finish = resolve));
    const roomDir = mkdtempSync(join(tmpdir(), "omb-webhook-room-"));
    const roomQueued: unknown[] = [];
    const posts: Array<{ payload: Record<string, unknown> }> = [];
    let sinkFails = true;
    const rooms = new WebhookManager({
      file: join(roomDir, "webhooks.json"),
      botState: () => "ready",
      enqueue: (input) => {
        roomQueued.push(input);
        return { id: `room-run-${roomQueued.length}` };
      },
      roomMember: () => ({ ok: true }),
      roomPost: async (_trigger, payload) => {
        await gate;
        if (sinkFails) throw Object.assign(new Error("the voice engine is asleep"), { status: 503 });
        posts.push({ payload: payload as Record<string, unknown> });
        return { posted: true, attachments: 1, threadId: "room-7-thread" };
      },
    });
    const created = rooms.create({ name: "Room brief", prompt: "", botId: "maus-1", delivery: "post", groupId: "room-7" });
    const receiver = await listenWebhookIngress(rooms, { port: 0 });
    const send = (deliveryId: string) => fetch(`${receiver.baseUrl}/hooks/${created.webhook.endpointId}/${created.secret}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": deliveryId },
      body: JSON.stringify({ text: "Deploy done", voiceNote: "deploy done" }),
    });
    try {
      const failing = send("room-evt-1");
      finish();
      expect((await failing).status).toBe(503);
      expect(posts).toHaveLength(0);
      expect(roomQueued).toHaveLength(0);
      expect(rooms.listAttempts().at(-1)).toMatchObject({ outcome: "rejected", statusCode: 503 });

      sinkFails = false;
      gate = new Promise<void>((resolve) => (finish = resolve));
      const accepted = send("room-evt-2");
      const early = await Promise.race([accepted.then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("pending"), 50))]);
      expect(early).toBe("pending");
      expect(posts).toHaveLength(0);
      finish();
      const response = await accepted;
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ accepted: true, duplicate: false, threadId: "room-7-thread" });
      expect(posts).toHaveLength(1);
      expect(posts[0]?.payload).toMatchObject({ text: "Deploy done", voiceNote: "deploy done" });
      expect(roomQueued).toHaveLength(0);
      expect(created.webhook.groupId).toBe("room-7");
    } finally {
      await new Promise<void>((resolve) => receiver.server.close(() => resolve()));
      rmSync(roomDir, { recursive: true, force: true });
    }
  });

  it("does not deduplicate separate requests that reuse a generic payload id", async () => {
    const credential = webhookCredential(ingress.baseUrl, endpointId, secret);
    const before = queued.length;
    const send = () => fetch(credential.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "shared-record", task: "Handle this update" }),
    });
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(202);
    expect(queued).toHaveLength(before + 2);
  });

  it("captures a verification event without queueing work", async () => {
    const created = manager.create({ name: "Verify", prompt: "", botId: "maus-1", enabled: false, verificationPending: true });
    const before = queued.length;
    const response = await fetch(webhookCredential(ingress.baseUrl, created.webhook.endpointId, created.secret).url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-event": "support.created" },
      body: JSON.stringify({ task: "Triage ticket 42" }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ accepted: true, captured: true });
    expect(queued).toHaveLength(before);
    expect(manager.list().find((webhook) => webhook.id === created.webhook.id)).toMatchObject({ verificationPending: false, enabled: false });
  });

  it("rejects invalid credentials, malformed JSON and oversized bodies", async () => {
    const unauthorized = await fetch(`${ingress.baseUrl}/hooks/${endpointId}/wrong`, { method: "POST", body: "{}" });
    expect(unauthorized.status).toBe(401);

    const malformed = await fetch(`${ingress.baseUrl}/hooks/${endpointId}/${secret}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);

    const oversized = await fetch(`${ingress.baseUrl}/hooks/${endpointId}/${secret}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1),
    });
    expect(oversized.status).toBe(413);
    expect(manager.listAttempts().filter((attempt) => attempt.webhookId === manager.list().find((webhook) => webhook.endpointId === endpointId)?.id && attempt.outcome === "rejected").length).toBeGreaterThanOrEqual(3);
  });

  it("takes the workspace claim only for a delivery it has authenticated", async () => {
    let claims = 0;
    const guarded = await listenWebhookIngress(manager, { port: 0, claimRequest: () => { claims += 1; return () => {}; } });
    try {
      expect((await fetch(`${guarded.baseUrl}/hooks/${endpointId}/wrong`, { method: "POST", body: "{}" })).status).toBe(401);
      expect(claims).toBe(0);
      expect((await fetch(`${guarded.baseUrl}/hooks/${endpointId}/${secret}`, { method: "POST", body: "{}" })).status).toBe(202);
      expect(claims).toBe(1);
    } finally {
      await new Promise<void>((resolve) => guarded.server.close(() => resolve()));
    }
  });
});

describe("malformed requests", () => {
  it("answers a request target that is not a URL with 400 and keeps serving", async () => {
    expect(await rawStatus(ingress.baseUrl, "//[")).toBe(400);
    expect(await rawStatus(ingress.baseUrl, "//[", "POST")).toBe(400);
    expect((await fetch(`${ingress.baseUrl}/health`)).status).toBe(200);
  });

  it("answers 500 when the handler itself fails instead of rejecting into the process", async () => {
    const failing = {
      authorize: () => true,
      receive: async () => { throw Object.assign(new Error("bad payload"), { status: 400 }); },
      recordRejected: () => { throw new Error("disk full"); },
    } as unknown as WebhookManager;
    const receiver = await listenWebhookIngress(failing, { port: 0 });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await fetch(`${receiver.baseUrl}/hooks/wh_failing`, { method: "POST", body: "{}" });
      expect(response.status).toBe(500);
      expect(logged).toHaveBeenCalledWith("webhooks: receiver failed", expect.objectContaining({ message: "disk full" }));
      expect((await fetch(`${receiver.baseUrl}/health`)).status).toBe(200);
    } finally {
      logged.mockRestore();
      await new Promise<void>((resolve) => receiver.server.close(() => resolve()));
    }
  });
});

describe("requests with a wrong secret", () => {
  it("answers a malformed escape in the URL secret with 401, not 500", async () => {
    const response = await fetch(`${ingress.baseUrl}/hooks/${endpointId}/%E0%A4%A`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Invalid webhook URL or secret" });
  });

  it("neither evicts real deliveries nor rewrites the file for each request", async () => {
    const floodDir = mkdtempSync(join(tmpdir(), "omb-webhook-flood-"));
    const file = join(floodDir, "webhooks.json");
    const emitted = new Set<string>();
    let runs = 0;
    const flooded = new WebhookManager({
      file,
      botState: () => "ready",
      enqueue: () => ({ id: `flood-run-${++runs}` }),
      emit: (frame) => { if (frame.kind === "webhook.attempt") emitted.add(frame.attempt.id); },
    });
    const created = flooded.create({ name: "CI", prompt: "Review", botId: "maus-1" });
    const receiver = await listenWebhookIngress(flooded, { port: 0 });
    const url = `${receiver.baseUrl}/hooks/${created.webhook.endpointId}`;
    const deliver = (id: string) => fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json", "idempotency-key": id },
      body: "{}",
    });
    try {
      expect((await deliver("real-1")).status).toBe(202);
      const written = statSync(file);
      for (let i = 0; i < 2_100; i += 1) {
        const response = await fetch(url, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "" });
        expect(response.status).toBe(401);
        await response.arrayBuffer();
      }
      const after = statSync(file);
      expect([after.ino, after.mtimeMs]).toEqual([written.ino, written.mtimeMs]);

      const attempts = flooded.listAttempts();
      expect(attempts.filter((attempt) => attempt.outcome === "accepted").map((attempt) => attempt.deliveryId)).toEqual(["real-1"]);
      const rejected = attempts.filter((attempt) => attempt.outcome === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ statusCode: 401, reason: "Invalid webhook URL or secret (2100 requests)" });
      expect(emitted.size).toBe(2);

      expect((await deliver("real-2")).status).toBe(202);
      const reloaded = new WebhookManager({ file, botState: () => "ready", enqueue: () => ({ id: "unused" }) });
      expect(reloaded.listAttempts().map((attempt) => [attempt.outcome, attempt.statusCode])).toEqual([
        ["accepted", 202],
        ["rejected", 401],
        ["accepted", 202],
      ]);
    } finally {
      await new Promise<void>((resolve) => receiver.server.close(() => resolve()));
      rmSync(floodDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("who can send to a webhook address", () => {
  it.each([
    ["http://127.0.0.1:8800", "computer"],
    ["http://127.8.0.1:8800", "computer"],
    ["http://localhost:8080", "computer"],
    ["http://[::1]:8800", "computer"],
    ["http://[::ffff:127.0.0.1]:8800", "computer"],
    ["http://192.168.1.20:8800", "network"],
    ["https://10.0.0.5", "network"],
    ["http://[fd12:3456::1]:8800", "network"],
    ["http://studio.local:8800", "network"],
    ["http://100.101.102.103:8800", "network"],
    ["http://studio.tail1234.ts.net:8800", "network"],
    ["https://studio.tail1234.ts.net", "internet"],
    ["https://studio.tail1234.ts.net.", "internet"],
    ["http://studio.tail1234.ts.net.:8800", "network"],
    ["https://bots.example.com", "internet"],
    ["http://203.0.113.7:8800", "internet"],
  ])("%s: %s", (baseUrl, reach) => {
    expect(webhookReach(baseUrl)).toBe(reach);
  });

  it("goes with the address: this computer without a public address, the internet with one", async () => {
    for (const [publicBaseUrl, reach] of [[undefined, "computer"], ["https://bots.example.com", "internet"]] as const) {
      const { webhookIngress, webhookIngressStatus } = await startWebhookIngress(manager, { port: 0, publicBaseUrl });
      expect(webhookIngressStatus()).toEqual({ available: true, baseUrl: webhookIngress!.baseUrl, reach });
      await new Promise<void>((resolve) => webhookIngress!.server.close(() => resolve()));
    }
  });
});

describe("advertised base URL", () => {
  it("hands senders the public base instead of the loopback listener", async () => {
    const proxied = await listenWebhookIngress(manager, { port: 0, publicBaseUrl: "https://bots.example.com/" });
    try {
      expect(proxied.baseUrl).toBe("https://bots.example.com");
      expect(proxied.localBaseUrl).toBe(`http://127.0.0.1:${proxied.port}`);
      expect(proxied.host).toBe("127.0.0.1");
      const credential = webhookCredential(proxied.baseUrl, endpointId, secret);
      expect(credential.endpointUrl).toBe(`https://bots.example.com/hooks/${endpointId}`);
      const health = await fetch(`http://127.0.0.1:${proxied.port}/health`);
      expect(health.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => proxied.server.close(() => resolve()));
    }
  });

  it("keeps a door's base on the receiver while the tunnel carries hook deliveries only", async () => {
    const proxied = await listenWebhookIngress(manager, { port: 0, publicBaseUrl: "https://bots.example.com/" });
    try {
      expect(doorBaseUrl(proxied, true)).toBe(`http://127.0.0.1:${proxied.port}`);
      expect(doorBaseUrl(proxied, false)).toBe("https://bots.example.com");
      expect(doorBaseUrl(null, true)).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => proxied.server.close(() => resolve()));
    }
  });

  // The compose files' Caddy runs in its own container and reaches the receiver over this socket, so a server that
  // restarts on its own never leaves Caddy behind in a network the new one is not in.
  it.skipIf(process.platform === "win32")("answers on its Unix socket too, replacing one a stopped server left", async () => {
    const socketPath = join(dir, "hooks.sock");
    // A server killed with -9 never unlinks its socket: the next one must still listen there.
    writeFileSync(socketPath, "left behind");
    const receiver = await listenWebhookIngress(manager, { port: 0, socketPath });
    try {
      expect(statSync(socketPath).isSocket()).toBe(true);
      const viaSocket = (path: string, method = "GET") => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const sent = request({ socketPath, path, method, headers: { host: "bots.example.com", "content-type": "application/json", "idempotency-key": "via-socket" } }, (response) => {
          let body = "";
          response.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        });
        sent.on("error", reject);
        sent.end(method === "POST" ? "{}" : undefined);
      });
      expect(await viaSocket("/health")).toEqual({ status: 200, body: JSON.stringify({ app: "openmausbot-webhooks", ready: true }) });
      expect((await viaSocket("/api/bots")).status).toBe(404);
      const before = queued.length;
      expect((await viaSocket(`/hooks/${endpointId}/${secret}`, "POST")).status).toBe(202);
      expect(queued).toHaveLength(before + 1);
    } finally {
      await new Promise<void>((resolve) => receiver.server.close(() => resolve()));
      await new Promise<void>((resolve) => receiver.socketServer?.close(() => resolve()) ?? resolve());
    }
  });

  // Every open chat page comes back at once after a restart, and Caddy answers 502 for each one the socket's queue can't take.
  it.runIf(process.platform === "linux")("takes a thousand connections at the same moment on its Unix socket", async () => {
    const socketPath = join(dir, "crowd.sock");
    const receiver = await listenWebhookIngress(manager, { port: 0, socketPath });
    try {
      const pages = Array.from({ length: 1_000 }, () => connect(socketPath));
      const refused = await Promise.all(pages.map((page) => new Promise<Error | undefined>((resolve) => page.once("connect", () => resolve(undefined)).once("error", resolve))));
      for (const page of pages) page.destroy();
      expect(refused.filter(Boolean)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => receiver.server.close(() => resolve()));
      await new Promise<void>((resolve) => receiver.socketServer!.close(() => resolve()));
    }
  });

  it("refuses a base that is not an absolute http(s) URL, naming the fix", () => {
    for (const bad of ["bots.example.com", "ftp://bots.example.com", "", "/hooks"]) {
      expect(() => advertisedWebhookBase(bad)).toThrow(/absolute http\(s\) URL such as https:\/\//);
    }
    expect(advertisedWebhookBase("http://10.0.0.5:8800///")).toBe("http://10.0.0.5:8800");
  });
});
