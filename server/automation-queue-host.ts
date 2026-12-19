import { join } from "node:path";
import { z } from "zod";

import { createAutomationQueues, QueueError } from "./automation-queues.ts";
import { ownerOrAdmin } from "./request-auth.ts";
import { PASS, type RouteHandler } from "./routes/pass.ts";
import { bearerSecret, header, json, readRawBytes, type IngressDoor } from "./webhook-ingress.ts";

const managePath = /^\/api\/automation-queues(?:\/([a-f0-9-]{36})(?:\/(pause|resume|resolve|rotate|report))?)?$/;
const ingressPath = /^\/hooks\/queues\/([a-f0-9-]{36})(?:\/(claim|finish))?$/;
const createInput = z.object({ name: z.string().trim().min(1).max(80) }).strict();
const rotateInput = z.object({ role: z.enum(["producer", "worker"]) }).strict();
const resolveInput = z.object({ id: z.uuid(), reviewId: z.uuid(), action: z.enum(["done", "retry", "skip"]) }).strict();
const claimInput = z.object({ claimId: z.uuid() }).strict();
const finishInput = claimInput.extend({ id: z.uuid(), action: z.enum(["done", "retry", "review"]) });

function parseBody(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new QueueError(400, "Expected a UTF-8 JSON body");
  }
}

function failure(error: unknown) {
  if (error instanceof QueueError) return error;
  if (error instanceof z.ZodError) return new QueueError(400, "Invalid queue request");
  if (error instanceof Error && "status" in error && error.status === 413) return new QueueError(413, "Queue request too large");
  if (error instanceof Error && "status" in error && error.status === 400) return new QueueError(400, "Could not read request");
  return new QueueError(503, "Queue unavailable");
}

export function createQueueHost(options: { dataDir: string; baseUrl: () => string | undefined; claimRequest: () => () => void; next: IngressDoor }) {
  const store = createAutomationQueues(join(options.dataDir, "automation-queues.db"));
  const routes: RouteHandler = async ({ req, res, auth, path, method, json, readBody }) => {
    const match = managePath.exec(path);
    if (!match) return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Administrator access required" });
    const [, queue, operation] = match;
    try {
      if (!queue) {
        if (method === "GET") return json(res, 200, { queues: store.list() });
        if (method === "POST") {
          const base = options.baseUrl();
          if (!base) throw new QueueError(503, "Webhook listener unavailable");
          const input = createInput.parse(await readBody(req, 2048));
          const created = store.create(input.name);
          return json(res, 201, { ...created, url: base + "/hooks/queues/" + created.id });
        }
      } else if (!operation) {
        if (method === "GET") return json(res, 200, store.inspect(queue));
        if (method === "DELETE") return json(res, 200, store.manage(queue, "delete"));
      } else if (operation === "report") {
        if (method === "GET") return json(res, 200, store.report(queue));
      } else if (method === "POST") {
        if (operation === "pause" || operation === "resume") return json(res, 200, store.manage(queue, operation));
        const body = await readBody(req, 2048);
        if (operation === "rotate") return json(res, 200, store.manage(queue, rotateInput.parse(body).role));
        const { id, action, reviewId } = resolveInput.parse(body);
        return json(res, 200, store.settle(queue, id, action, { reviewId }));
      }
      return json(res, 405, { error: "Unsupported queue operation" });
    } catch (error) {
      const { status, message } = failure(error);
      return json(res, status, { error: message });
    }
  };

  const door: IngressDoor = async (req, res, url) => {
    const match = ingressPath.exec(url.pathname);
    if (!match) return options.next(req, res, url);
    const queue = match[1]!, operation = match[2];
    let release: (() => void) | undefined;
    try {
      if (req.method !== "POST") throw new QueueError(405, "Use POST");
      const token = bearerSecret(req);
      store.check(queue, { role: operation ? "worker" : "producer", token });
      release = options.claimRequest();
      if (header(req, "content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        throw new QueueError(415, "Expected application/json");
      }
      if (!operation) {
        const key = header(req, "idempotency-key")?.trim();
        if (!key || !/^[\x21-\x7e]{1,200}$/.test(key)) throw new QueueError(400, "Supply a stable Idempotency-Key");
        const bytes = await readRawBytes(req);
        parseBody(bytes);
        json(res, 202, store.enqueue(queue, token, key, bytes));
      } else {
        const input = parseBody(await readRawBytes(req, 2048));
        if (operation === "claim") {
          json(res, 200, store.claim(queue, token, claimInput.parse(input).claimId));
        } else {
          const { id, claimId, action } = finishInput.parse(input);
          json(res, 200, store.settle(queue, id, action, { token, claimId }));
        }
      }
    } catch (error) {
      const { status, message } = failure(error);
      json(res, status, { error: message });
    } finally {
      release?.();
    }
    return true;
  };
  return { routes, door, close: store.close };
}
