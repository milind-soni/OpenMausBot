import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createSpeechEnrollment, type ApprovalMail } from "./speech-enrollment.ts";

const mac = generateKeyPairSync("ed25519").publicKey;
const identity = { account: "account", verifiedEmail: "owner@example.invalid", server: "https://desk.example.invalid", session: "session" };
const request = { ...identity, device: "mac", key: mac };

it("requires the private email proof as well as a matching Mac and server", async () => {
  using db = new DatabaseSync(":memory:");
  const send = vi.fn(async (_mail: ApprovalMail) => {});
  const service = createSpeechEnrollment(db, send);
  const challenge = await service.begin(request);
  const email = send.mock.calls[0]![0];
  expect(email).toMatchObject({ to: identity.verifiedEmail, server: identity.server, match: challenge.match });
  expect(challenge).toEqual({ match: email.match, server: identity.server });
  expect(service.finish(request, challenge.match, challenge.match)).toBeUndefined();
  expect(service.find(identity.account, request.device)).toBeUndefined();
  for (const change of [{ account: "other" }, { verifiedEmail: "new@example.invalid" }, { server: "https://other.invalid" },
    { session: "other" }, { device: "new" }, { key: generateKeyPairSync("ed25519").publicKey }]) {
    expect(service.finish({ ...request, ...change }, challenge.match, email.proof)).toBeUndefined();
  }
  expect(service.finish(request, "wrong", email.proof)).toBeUndefined();
  const id = service.finish(request, challenge.match, email.proof);
  expect(id).toBeTruthy();
  expect(service.find(identity.account, request.device)?.id).toBe(id);
  expect(service.finish(request, challenge.match, email.proof)).toBeUndefined();
});

it("limits resends and rejects expired, replaced and undelivered approvals", async () => {
  using db = new DatabaseSync(":memory:");
  let time = 0;
  const send = vi.fn(async (_mail: ApprovalMail) => {});
  const service = createSpeechEnrollment(db, send, () => time);
  await service.begin(request);
  const first = send.mock.calls[0]![0];
  await expect(service.begin(request)).rejects.toThrow();
  time += 31_000;
  await service.begin(request);
  expect(service.finish(request, first.match, first.proof)).toBeUndefined();
  const second = send.mock.calls[1]![0];
  time += 600_000;
  expect(service.finish(request, second.match, second.proof)).toBeUndefined();
  send.mockRejectedValueOnce(new Error("delivery error"));
  await expect(service.begin(request)).rejects.toThrow();
  const failed = send.mock.calls[2]![0];
  expect(service.finish(request, failed.match, failed.proof)).toBeUndefined();
});

it("never delivers to an unverified address or a non-canonical server", async () => {
  using db = new DatabaseSync(":memory:");
  const send = vi.fn(async (_mail: ApprovalMail) => {});
  const service = createSpeechEnrollment(db, send);
  for (const change of [{ verifiedEmail: "" }, { verifiedEmail: "a@example.invalid,b@example.invalid" },
    { server: "https://owner@other.invalid" }, { server: "http://example.invalid" }, { session: "" }]) {
    await expect(service.begin({ ...request, ...change })).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it("refuses a superseded send, even when it finishes last, and caps wrong attempts", async () => {
  using db = new DatabaseSync(":memory:");
  let time = 0;
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async (_mail: ApprovalMail) => {}).mockImplementationOnce(() => slow);
  const service = createSpeechEnrollment(db, send, () => time);
  const first = service.begin(request);
  const old = send.mock.calls[0]![0];
  expect(service.finish(request, old.match, old.proof)).toBeUndefined();
  time += 31_000;
  await service.begin(request);
  release();
  await expect(first).rejects.toThrow();
  const next = send.mock.calls[1]![0];
  for (let i = 0; i < 5; i++) expect(service.finish(request, next.match, "00000000")).toBeUndefined();
  expect(service.finish(request, next.match, next.proof)).toBeUndefined();
  expect(service.find(request.account, request.device)).toBeUndefined();
});

it("binds the approval email to the encrypted desktop identity, never an HTTP address", async () => {
  using db = new DatabaseSync(":memory:");
  const send = vi.fn(async (_mail: ApprovalMail) => {});
  const service = createSpeechEnrollment(db, send);
  const server = "desktop:" + "ab".repeat(16);
  for (const bad of ["http://desktop.ts.net", server + " ", "desktop:abc", server.toUpperCase()]) {
    await expect(service.begin({ ...request, server: bad })).rejects.toThrow();
  }
  const { match } = await service.begin({ ...request, server });
  const mail = send.mock.calls[0]![0];
  expect(mail).toMatchObject({ server, match });
  expect(service.finish({ ...request, server: "desktop:" + "cd".repeat(16) }, match, mail.proof)).toBeUndefined();
  expect(service.finish({ ...request, server }, match, mail.proof)).toBeTruthy();
});
