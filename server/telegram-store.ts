import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";
import { telegramToken, telegramUser } from "./telegram-api.ts";

const account = z.object({
  token: telegramToken, username: telegramUser, chatId: z.number().int().positive(), account: z.string(),
  since: z.number().int(), lastUpdate: z.number(), offset: z.number().int().nonnegative(), botId: z.string(), threadId: z.string().optional(),
  pending: z.array(z.object({ id: z.string(), notified: z.boolean().optional(), sent: z.number().int().nonnegative().optional() })).max(8),
});
export type TelegramAccount = z.infer<typeof account>;

export function telegramStore(dir: string) {
  const file = join(dir, "telegram.json.enc"), keyFile = join(dir, "telegram-key");
  let key: string | undefined;
  function secret(create: boolean) {
    if (key) return key;
    if (create && !existsSync(keyFile)) {
      mkdirSync(dir, { recursive: true });
      writeFileAtomic(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    }
    const raw = readFileSync(keyFile, "utf8");
    if (!/^[a-f0-9]{64}$/.test(raw)) throw new Error("Invalid key");
    return key = raw;
  }
  return {
    load(): TelegramAccount | undefined {
      if (!existsSync(file)) return;
      return account.parse(JSON.parse(decryptBrowserState(readFileSync(file), secret(false))));
    },
    save(value: TelegramAccount) {
      writeFileAtomic(file, encryptBrowserState(JSON.stringify(account.parse(value)), secret(true)), { mode: 0o600 });
    },
    clear() {
      rmSync(file, { force: true });
      rmSync(keyFile, { force: true });
      key = undefined;
    },
  };
}
