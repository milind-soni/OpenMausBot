// The person's iCloud Calendar sign-in (Apple ID and app-specific password), sealed under a key of its own (a 0600 file
// beside the store) the way the Email connector keeps mailboxes. No route, card, bot or log ever gets the password back.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "../browser-sites.ts";

export const ICLOUD_CALENDAR_FILE = "icloud-calendar.json.enc";
export const ICLOUD_CALENDAR_KEY_FILE = "icloud-calendar-key";

const accountSchema = z.object({
  appleId: z.string().min(3).max(320),
  password: z.string().min(1).max(256),
  connectedAt: z.number(),
  problem: z.string().max(400).optional(),
});
const fileSchema = z.object({ version: z.literal(1), account: accountSchema });

/** The connected Apple ID with its app-specific password. Server-only. */
export type ICloudCalendarAccount = z.infer<typeof accountSchema>;

export class ICloudCalendarStore {
  private readonly file: string;
  private readonly keyFile: string;
  private cache: { account: ICloudCalendarAccount | null } | null = null;
  private unreadableWarned = false;

  constructor(dataDir: string) {
    this.file = join(dataDir, ICLOUD_CALENDAR_FILE);
    this.keyFile = join(dataDir, ICLOUD_CALENDAR_KEY_FILE);
  }

  private key(create: boolean): string | null {
    try {
      const existing = readFileSync(this.keyFile, "utf8").trim();
      if (/^[0-9a-f]{64}$/u.test(existing)) return existing;
    } catch {}
    if (!create) return null;
    const key = randomBytes(32).toString("hex");
    mkdirSync(join(this.keyFile, ".."), { recursive: true });
    writeFileAtomic(this.keyFile, `${key}\n`, { mode: 0o600 });
    return key;
  }

  get(): ICloudCalendarAccount | null {
    if (this.cache) return this.cache.account;
    let account: ICloudCalendarAccount | null = null;
    if (existsSync(this.file)) {
      try {
        const key = this.key(false);
        if (!key) throw new Error("missing key");
        account = fileSchema.parse(JSON.parse(decryptBrowserState(readFileSync(this.file), key))).account;
      } catch {
        // Never log an unreadable file's contents.
        if (!this.unreadableWarned) console.warn("iCloud Calendar: the saved sign-in could not be opened; connect it again");
        this.unreadableWarned = true;
        return null;
      }
    }
    this.cache = { account };
    return account;
  }

  put(account: ICloudCalendarAccount): void {
    const parsed = fileSchema.parse({ version: 1, account });
    const key = this.key(true)!;
    mkdirSync(join(this.file, ".."), { recursive: true });
    writeFileAtomic(this.file, encryptBrowserState(JSON.stringify(parsed), key), { mode: 0o600 });
    this.cache = { account: parsed.account };
  }

  remove(): boolean {
    if (!this.get()) return false;
    rmSync(this.file, { force: true });
    this.cache = { account: null };
    return true;
  }

  /** Says the password stopped working, only while it is still the one that failed. */
  markProblem(password: string, problem: string | undefined): void {
    const current = this.get();
    if (!current || current.password !== password || current.problem === problem) return;
    const { problem: _problem, ...rest } = current;
    this.put({ ...rest, ...(problem ? { problem } : {}) });
  }

  /** The password, for secret redaction. */
  secretValues(): string[] {
    const account = this.get();
    return account ? [account.password] : [];
  }
}
