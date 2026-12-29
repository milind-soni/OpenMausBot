import { expect, it, vi } from "vitest";

import { MAX_MESSAGE_BYTES, openGuard, readMessage } from "./client.ts";
import type { EmailAccount } from "./store.ts";

const fake = vi.hoisted(() => ({
  source: Buffer.alloc(0) as Buffer,
  declaredSize: 0,
  query: null as null | { source?: boolean | { start?: number; maxLength?: number } },
  returned: Buffer.alloc(0) as Buffer,
}));
vi.mock("imapflow", () => ({ ImapFlow: class {
  on() {} async connect() {} async logout() {}
  async getMailboxLock() { return { release() {} }; }
  async fetchOne(_uid: string, query: { source?: boolean | { start?: number; maxLength?: number } }) {
    if (!query.source) return { uid: 9, size: fake.declaredSize };
    fake.query = query as typeof fake.query;
    fake.returned = fake.source;
    return { uid: 9, source: fake.source };
  }
} }));

const account: EmailAccount = {
  address: "me@example.test", username: "me", password: "fixture-only", connectedAt: 0,
  imap: { host: "imap.example.test", port: 993, secure: true },
};

const headers = Buffer.from("From: Sender <sender@example.test>\r\nSubject: Notes\r\n\r\nHello");

it("asks the server for a bounded byte range of the source", async () => {
  fake.source = headers;
  fake.declaredSize = headers.length;
  await readMessage(account, openGuard, { mailbox: "INBOX", uid: 9 });
  expect(fake.query?.source).toEqual({ start: 0, maxLength: MAX_MESSAGE_BYTES + 1 });
});

it("refuses a source longer than the size ceiling even when the envelope under-reported its size", async () => {
  fake.source = Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x61);
  fake.declaredSize = 1024;
  await expect(readMessage(account, openGuard, { mailbox: "INBOX", uid: 9 })).rejects.toMatchObject({ code: "too-big" });
});

it("reads a message at the ceiling", async () => {
  fake.source = headers;
  fake.declaredSize = headers.length;
  const message = await readMessage(account, openGuard, { mailbox: "INBOX", uid: 9 });
  expect(message.text).toBe("Hello");
});
