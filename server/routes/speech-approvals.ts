import { randomUUID, verify } from "node:crypto";

import type { SpeechRegistration } from "./speech-devices.ts";

type ReviewedLine = { text: string; sendId: string };
type Approval = { session?: string; audience: string; live: () => boolean; reviewed?: ReviewedLine };
export type AdmitSpeech = (grant: unknown, audience: string, line?: ReviewedLine, session?: string) => (() => boolean) | undefined;

export function createSpeechApprovals() {
  const calls = new Map<string, Approval>();

  // Resolve the registration from the authenticated account and device.
  function challenge(audience: string, lifetime: AbortSignal, registration: () => SpeechRegistration | undefined, line?: ReviewedLine, binding?: { session: string; server: string }) {
    lifetime.throwIfAborted();
    const current = registration();
    const key = current?.key;
    if (!current || key?.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new Error("Unregistered Mac");
    const reviewed = line && { text: line.text, sendId: line.sendId };
    const scope = reviewed ? ["quick", reviewed.sendId, reviewed.text] : ["call"];
    const payload = Buffer.from(JSON.stringify(["speech-v1", randomUUID(), current.id, audience, ...scope, ...(binding ? [binding.server] : [])]));
    const live = () => {
      if (lifetime.aborted) return false;
      const active = registration();
      return active?.id === current.id && active.key.equals(key);
    };
    let pending = true;
    const confirm = (signature: Buffer) => {
      if (!pending) return;
      pending = false;
      if (!live() || signature.length !== 64 || !verify(null, payload, key, signature)) return;
      const grant = randomUUID();
      calls.set(grant, { audience, live, reviewed, session: binding?.session });
      lifetime.addEventListener("abort", () => calls.delete(grant), { once: true });
      return grant;
    };
    return { payload: Buffer.from(payload), confirm };
  }

  const admit: AdmitSpeech = (grant, audience, line, session) => {
    if (typeof grant !== "string") return;
    const call = calls.get(grant);
    if (!call || (call.session !== undefined && call.session !== session) || call.audience !== audience || !call.live()) return;
    if (call.reviewed) {
      if (!line || line.sendId !== call.reviewed.sendId || line.text !== call.reviewed.text) return;
      calls.delete(grant);
    }
    return call.live;
  };
  return { challenge, admit };
}
