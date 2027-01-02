// The person's side of webhook automations. Deliveries land on a separate webhook-only loopback listener, so a relay never
// exposes the rest of the control surface. Only the list is a client route; the rest, the address included, needs admin.
import { randomUUID } from "node:crypto";

import type { WebhookIngressStatus } from "../../shared/webhooks.ts";
import { webhookVisible } from "../bot-visibility.ts";
import { fromPairedDevice, type RequestAuth } from "../request-auth.ts";
import { webhookCredential } from "../webhook-ingress.ts";
import type { WebhookManager } from "../webhooks.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export interface WebhookRouteDeps {
  webhooks: WebhookManager;
  ingress: () => WebhookIngressStatus;
  visible: (auth: RequestAuth) => { everything: boolean; bot(id: string): boolean; group(id: string): boolean };
  /** On a team, the person a webhook made by this request is the work of. */
  maker?: (auth: RequestAuth) => string | undefined;
}

/** What the owner's paired phone may send to make or change a webhook: the fields the desktop's own editor sends. A room
 * webhook, a payload filter and a delivery mode stay with a bot in chat or the computer. */
const PAIRED_DEVICE_WEBHOOK_FIELDS: ReadonlySet<string> = new Set(["name", "prompt", "botId", "runOn", "enabled", "verificationPending", "eventTypes", "maxPendingRuns"]);
const pairedDeviceWebhookViolation = (body: unknown) =>
  !body || typeof body !== "object" || Array.isArray(body) ? "body" : Object.keys(body).find((key) => !PAIRED_DEVICE_WEBHOOK_FIELDS.has(key)) ?? null;

export function createWebhookRoutes({ webhooks, ingress, visible, maker }: WebhookRouteDeps): RouteHandler {
  const withCredential = (webhook: { endpointId: string }, secret: string) => {
    const status = ingress();
    return { ingress: status, credential: webhookCredential(status.baseUrl, webhook.endpointId, secret) };
  };
  return async ({ req, res, path, method, auth, json, readBody }: RouteContext) => {
    if (path === "/api/webhooks" && method === "GET") {
      const seen = visible(auth);
      const shownHooks = webhooks.list().filter((webhook) => webhookVisible(webhook, seen));
      const shownIds = new Set(shownHooks.map((webhook) => webhook.id));
      return json(res, 200, { webhooks: shownHooks, attempts: webhooks.listAttempts().filter((attempt) => seen.everything || shownIds.has(attempt.webhookId)), ingress: ingress() });
    }
    if (path === "/api/webhooks" && method === "POST") {
      const body = await readBody(req);
      const refused = fromPairedDevice(req, auth) ? pairedDeviceWebhookViolation(body) : null;
      if (refused) return json(res, 403, { error: `${refused} is set on your computer` });
      // Security: on a Team Cloud an admin may not see another person's own MausBot; a webhook into it is answered
      // exactly as one into a bot that does not exist.
      if (body && typeof body === "object" && !Array.isArray(body) && !webhookVisible(body, visible(auth))) body.botId = randomUUID();
      const created = webhooks.create(body, maker?.(auth));
      return json(res, 201, { webhook: created.webhook, ...withCredential(created.webhook, created.secret) });
    }
    const match = path.match(/^\/api\/webhooks\/([\w-]+)(?:\/(rotate|test|address))?$/);
    if (!match) return PASS;
    const id = match[1]!;
    const known = webhooks.list().find((webhook) => webhook.id === id);
    if (known && !webhookVisible(known, visible(auth))) return json(res, 404, { error: "no such webhook" });
    if (match[2] === "test" && method === "POST") {
      const result = webhooks.test(id, await readBody(req));
      return result ? json(res, 202, result) : json(res, 404, { error: "no such webhook" });
    }
    if (match[2] === "rotate" && method === "POST") {
      const rotated = webhooks.rotateSecret(id);
      return rotated ? json(res, 200, { webhook: rotated.webhook, ...withCredential(rotated.webhook, rotated.secret) }) : json(res, 404, { error: "no such webhook" });
    }
    // The address as it is now, which the owning bot may already have given an app: reading it never replaces it.
    if (match[2] === "address" && method === "GET") {
      const current = webhooks.currentSecret(id, false);
      if (!current || !webhookVisible(current.webhook, visible(auth))) return json(res, 404, { error: "no such webhook" });
      if (!current.secret) return json(res, 404, { error: "this address was made before addresses were kept", kept: false });
      return json(res, 200, { webhook: current.webhook, ...withCredential(current.webhook, current.secret) });
    }
    if (!match[2] && method === "PATCH") {
      const patch = await readBody(req);
      const refused = fromPairedDevice(req, auth) ? pairedDeviceWebhookViolation(patch) : null;
      if (refused) return json(res, 403, { error: `${refused} is set on your computer` });
      const asked = patch && typeof patch === "object" && !Array.isArray(patch) ? patch as Record<string, unknown> : null;
      // Security: the same rule as POST, on the webhook this patch would leave behind. Re-pointing one at a bot or a
      // room this viewer cannot see is answered as for a webhook that does not exist, and nothing is changed.
      if (known && asked) {
        // Trimmed the way the manager trims before it stores, so a padded id is judged as the id it becomes.
        const cleaned = (value: unknown) => (typeof value === "string" ? value.trim() : value);
        const next = { botId: cleaned(asked.botId ?? known.botId), groupId: cleaned(asked.groupId === undefined ? known.groupId : asked.groupId) };
        if (!webhookVisible(next, visible(auth))) return json(res, 404, { error: "no such webhook" });
      }
      // Taken over as a routine is (routes/routines.ts): one that is nobody's, or whose maker lost the bot or can't use the
      // one it is moved to, is theirs once they write its instructions, and nobody's when they only turn it on.
      const barred = webhooks.barred(id), nobodys = webhooks.work(id)?.maker === null, person = maker?.(auth);
      const webhook = webhooks.update(id, patch, () => {
        if (!nobodys && !barred && !webhooks.barred(id)) return undefined;
        if (person && asked && "prompt" in asked) return person;
        return !nobodys && asked?.enabled === true ? null : undefined;
      });
      return webhook ? json(res, 200, { webhook }) : json(res, 404, { error: "no such webhook" });
    }
    if (!match[2] && method === "DELETE") {
      return webhooks.remove(id) ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such webhook" });
    }
    return PASS;
  };
}
