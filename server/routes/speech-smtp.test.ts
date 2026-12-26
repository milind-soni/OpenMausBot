import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { MailMessage } from "../sign-in-mail.ts";
import { createSmtpEnrollment, speechAccount } from "./speech-smtp.ts";

const server = "https://desk.example.invalid";
const email = "owner@example.invalid";
const session = { id: "session", email, userId: `email:${email}` };
const mac = { device: "mac", key: generateKeyPairSync("ed25519").publicKey };

function setup(db: DatabaseSync) {
  const sendMail = vi.fn(async (_message: MailMessage) => {});
  const enroll = createSmtpEnrollment(db, () => server, {
    url: "smtps://sender%40example.invalid@smtp.example.invalid", transport: { sendMail },
  });
  return { enroll, sendMail };
}

it("sends a separate Mac approval to the session owner and binds completion to that session", async () => {
  using db = new DatabaseSync(":memory:");
  const { enroll, sendMail } = setup(db);
  const input = { ...mac, verifiedEmail: "other@example.invalid", server: "https://other.invalid" };
  const challenge = await enroll.begin(session, input);
  const message = sendMail.mock.calls[0]![0];
  expect(message).toMatchObject({ to: email, from: "sender@example.invalid", subject: "Approve a new Mac for MausBot" });
  expect(message.text).toContain(server);
  expect(message.text).toContain(challenge.match);
  const proof = message.text.match(/\b\d{8}\b/)![0];
  expect(challenge).toEqual({ server, match: expect.stringMatching(/^\d{6}$/) });
  expect(enroll.finish({ ...session, id: "changed" }, mac, challenge.match, proof)).toBeUndefined();
  expect(enroll.finish(session, mac, challenge.match, proof)).toBeTruthy();
});

it("refuses sessions without a verified SMTP identity and masks delivery failures", async () => {
  using db = new DatabaseSync(":memory:");
  const { enroll, sendMail } = setup(db);
  for (const invalid of [{ id: "pair" }, { ...session, userId: "other" }]) {
    await expect(enroll.begin(invalid, mac)).rejects.toThrow();
  }
  expect(sendMail).not.toHaveBeenCalled();
  sendMail.mockRejectedValueOnce(new Error("sensitive SMTP details"));
  await expect(enroll.begin(session, mac)).rejects.toThrow("Mac approval unavailable");
  expect(enroll.find(speechAccount(session, server)!, mac.device)).toBeUndefined();
});
