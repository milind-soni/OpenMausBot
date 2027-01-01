import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";
import { telegramToken, telegramUser } from "./telegram-api.ts";

export const TELEGRAM_DM_LIMIT = 20;
export const TELEGRAM_GROUP_LIMIT = 8;

const pending = z.object({
  id: z.string(), person: z.string(), notified: z.boolean().optional(), sent: z.number().int().nonnegative().optional(),
  voice: z.boolean().optional(),
});
const route = z.object({
  chatId: z.number().int(), topic: z.number().int().positive().optional(), since: z.number().int(),
  botId: z.string(), threadId: z.string().optional(), pending: z.array(pending).max(TELEGRAM_GROUP_LIMIT),
});
const member = route.extend({
  pending: z.array(pending).max(TELEGRAM_DM_LIMIT),
  chatId: z.number().int().positive(), account: z.string(), person: z.string(), session: z.string().optional(),
  spoken: z.boolean().optional(),
});
const group = route.extend({ chatId: z.number().int().negative(), title: z.string(), key: z.string() });
const connection = z.object({
  telegramId: z.number().int().positive().optional(), token: telegramToken, username: telegramUser, offset: z.number().int().nonnegative(), lastUpdate: z.number(),
});
const account = connection.extend({ team: z.boolean(), members: z.array(member), groups: z.array(group).max(50) });
const legacy = connection.merge(member.omit({ person: true, pending: true })).extend({
  pending: z.array(pending.omit({ person: true })),
});
export type TelegramAccount = z.infer<typeof account>;
export type TelegramMember = z.infer<typeof member>;
export type TelegramRoute = z.infer<typeof route>;

function restore(raw: unknown): TelegramAccount {
  const current = account.safeParse(raw);
  if (current.success) return current.data;
  const { token, username, offset, lastUpdate, pending, ...owner } = legacy.parse(raw);
  return account.parse({ token, username, offset, lastUpdate, team: false, groups: [],
    members: [{ ...owner, person: "owner", pending: pending.map(item => ({ ...item, person: "owner" })) }] });
}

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
      return restore(JSON.parse(decryptBrowserState(readFileSync(file), secret(false))));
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
