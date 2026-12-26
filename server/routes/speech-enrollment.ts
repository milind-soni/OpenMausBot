import { createHash, randomInt, timingSafeEqual, type KeyObject } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SIGNIN_CODE_RESEND_MS, SIGNIN_CODE_TRIES, SIGNIN_CODE_TTL_MS } from "../sign-in-mail.ts";
import { speechDevices } from "./speech-devices.ts";

export type ApprovalMail = { to: string; server: string; match: string; proof: string };
// Only device and key come from the Mac. Resolve the other fields from live server state on both requests.
type Request = { account: string; verifiedEmail: string; server: string; session: string; device: string; key: KeyObject };
type Pending = { binding: string; match: string; digest: Buffer; sentAt: number; tries: number; delivered: boolean };
const digest = (proof: string) => createHash("sha256").update(proof).digest();
const publicKey = (key: KeyObject) => key.export({ type: "spki", format: "der" }).toString("base64");

export function verifiedSpeechHost(server: string) {
  return /^desktop:[0-9a-f]{32}$/.test(server) || (server.startsWith("https://") && new URL(server).origin === server);
}

function binding({ account, verifiedEmail, server, session, device, key }: Request) {
  if (!account.trim() || !session.trim() || !/^[\w-]{1,128}$/.test(device) ||
      !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(verifiedEmail) ||
      !verifiedSpeechHost(server) ||
      key.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new Error("Invalid Mac enrollment");
  return JSON.stringify([account, verifiedEmail, server, session, device, publicKey(key)]);
}

export function createSpeechEnrollment(db: DatabaseSync, deliver: (mail: ApprovalMail) => Promise<void>, now = Date.now) {
  const pending = new Map<string, Pending>();
  let approved: Request | undefined;
  const devices = speechDevices(db, entry => !!approved && entry.account === approved.account &&
    entry.device === approved.device && entry.publicKey === publicKey(approved.key));

  async function begin(request: Request) {
    const scope = binding(request);
    const { account, verifiedEmail, server } = request;
    const sentAt = now();
    for (const [id, entry] of pending) if (sentAt - entry.sentAt >= SIGNIN_CODE_TTL_MS) pending.delete(id);
    const existing = pending.get(account);
    if (existing ? sentAt - existing.sentAt < SIGNIN_CODE_RESEND_MS : pending.size >= 1000) throw new Error("Too many requests");
    const match = String(randomInt(100000, 1000000));
    const proof = String(randomInt(10000000, 100000000));
    const entry = { binding: scope, match, digest: digest(proof), sentAt, tries: 0, delivered: false };
    pending.set(account, entry);
    try {
      await deliver({ to: verifiedEmail, server, match, proof });
      if (pending.get(account) !== entry || now() - sentAt >= SIGNIN_CODE_TTL_MS) throw new Error();
      entry.delivered = true;
      return { server, match };
    } catch {
      throw new Error("Mac approval unavailable");
    }
  }

  function finish(request: Request, match: string, proof: string) {
    const { account, device, key } = request;
    const entry = pending.get(account);
    if (!entry?.delivered || now() - entry.sentAt >= SIGNIN_CODE_TTL_MS ||
        entry.binding !== binding(request) || match !== entry.match) return;
    if (!/^\d{8}$/.test(proof) || !timingSafeEqual(entry.digest, digest(proof))) {
      if (++entry.tries >= SIGNIN_CODE_TRIES) pending.delete(account);
      return;
    }
    pending.delete(account);
    approved = request;
    try {
      return devices.register(account, device, key);
    } finally {
      approved = undefined;
    }
  }

  return { begin, finish, find: devices.find, revoke: devices.revoke };
}
