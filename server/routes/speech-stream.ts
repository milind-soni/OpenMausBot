import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createSpeechApprovals } from "./speech-approvals.ts";
import type { SpeechRegistration } from "./speech-devices.ts";
import { verifiedSpeechHost } from "./speech-enrollment.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const opening = z.object({
  server: z.string().max(2048),
  device: z.string().regex(/^[\w-]{1,128}$/),
  audience: z.string().regex(/^[a-f0-9]{64}$/),
  line: z.object({
    sendId: z.string().regex(/^[\w-]{16,80}$/),
    text: z.string().min(1).max(16000).refine(text => text === text.trim() && !text.includes("\0")),
  }).strict().optional(),
}).strict();
const confirmation = z.object({ id: z.string().uuid(), signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/) }).strict();
type Pending = { session: string; confirm: (signature: Buffer) => string | undefined };

export function createSpeechStream(origin: () => string | null, find: (session: string, device: string) => SpeechRegistration | undefined) {
  const approvals = createSpeechApprovals();
  const pending = new Map<string, Pending>();
  const route: RouteHandler = async ({ method, path, auth, req, res, json, readBody }) => {
    const confirming = path === "/api/speech/devices/confirm";
    if (method !== "POST" || (!confirming && path !== "/api/speech/devices/challenge")) return PASS;
    const deny = () => json(res, 403, { code: "speech_approval_denied" });
    if (auth.kind !== "session" || !auth.scopes.includes("client") || auth.session.installation) return deny();
    const session = auth.session.id;
    const body = await readBody(req, confirming ? 1024 : 100_000);
    if (req.aborted || res.destroyed) return deny();
    res.setHeader("Cache-Control", "no-store");
    if (confirming) {
      const parsed = confirmation.safeParse(body);
      if (!parsed.success) return deny();
      const { id, signature } = parsed.data;
      const request = pending.get(id);
      if (!request || request.session !== session) return deny();
      pending.delete(id);
      const grant = request.confirm(Buffer.from(signature, "base64"));
      return grant ? json(res, 200, { grant }) : deny();
    }
    const parsed = opening.safeParse(body);
    if (!parsed.success) return deny();
    const { server, device, audience, line } = parsed.data;
    const registration = () => {
      try {
        if (server === origin() && verifiedSpeechHost(server)) return find(session, device);
      } catch {
        return undefined;
      }
    };
    const life = new AbortController();
    let challenge;
    try {
      challenge = approvals.challenge(audience, life.signal, registration, line, { session, server });
    } catch {
      return deny();
    }
    const id = randomUUID();
    pending.set(id, { session, confirm: challenge.confirm });
    // The Mac keeps this response open through the call or the single reviewed send.
    res.once("close", () => {
      pending.delete(id);
      life.abort();
    });
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "X-Accel-Buffering": "no" });
    res.write(JSON.stringify({ id, payload: challenge.payload.toString("base64") }) + "\n");
  };
  return { route, admitSpeech: approvals.admit };
}
