import { expect, it, vi } from "vitest";
import type { Store } from "../store.ts";
import { checkProposalPersistence } from "./proposal-persistence.ts";

it("counts only this sender's pending proposals and checks ownership even for full access", () => {
  const bot = vi.fn<Store["bot"]>().mockReturnValue({ id: "a" } as ReturnType<Store["bot"]>);
  const pending = { routineRequest: { botId: "a" } };
  const cards = [...Array.from({ length: 7 }, () => pending), { ...pending, dismissed: true },
    { ...pending, expired: true }, { ...pending, answered: "allow" }, { routineRequest: { botId: "b" } }];
  const activePath = () => cards.map(card => ({ card })) as ReturnType<Store["activePath"]>;
  const check = (thread: string, full = false) => checkProposalPersistence(
    { bot, activePath }, (_, id) => id === "own", () => full, "a", thread, true, "proposal",
  );
  expect(check("own")).toEqual({ ok: true });
  cards.push(pending);
  expect(check("own")).toMatchObject({ ok: false, status: 429 });
  expect(check("own", true)).toEqual({ ok: true });
  expect(check("other", true)).toMatchObject({ ok: false, status: 403 });
  bot.mockReturnValue(null);
  expect(check("own", true)).toMatchObject({ ok: false, status: 403 });
});
