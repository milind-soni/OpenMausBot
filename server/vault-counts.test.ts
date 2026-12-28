import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { EMAIL_KEY_FILE, EmailStore } from "./email/store.ts";
import { ICLOUD_CALENDAR_KEY_FILE, ICloudCalendarStore } from "./icloud-calendar/store.ts";

it.each([EMAIL_KEY_FILE, ICLOUD_CALENDAR_KEY_FILE])("retries a masked word count after restoring %s", file => {
  const dir = mkdtempSync(join(tmpdir(), "vault-count-"));
  const key = join(dir, file);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const account = { password: "restore-me", connectedAt: 1 };
    const address = "user@example.com";
    if (file === EMAIL_KEY_FILE) {
      new EmailStore(dir).put({ ...account, address, username: address, imap: { host: "imap.example.com", port: 993, secure: true } });
    } else {
      new ICloudCalendarStore(dir).put({ ...account, appleId: address });
    }
    renameSync(key, key + ".offline");
    const store = file === EMAIL_KEY_FILE ? new EmailStore(dir) : new ICloudCalendarStore(dir);
    expect(store.secretValues()).toEqual([]);
    expect(store.secretValues()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    renameSync(key + ".offline", key);
    expect(store.secretValues()).toEqual([account.password]);
  } finally {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
