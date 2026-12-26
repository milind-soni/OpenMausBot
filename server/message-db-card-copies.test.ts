import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, importThread } from "./message-db.ts";
import { cardLineSearch } from "./message-db-card-copies.ts";
import type { Message } from "./store.ts";

const CHAT = "chat", HOUR = 60 * 60_000, START = 1_000 * HOUR;

beforeEach(() => { closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); });
afterEach(() => { closeMessageDb(); });

/** The chat's rows: a bot line a minute, and `extra` ones beside them. */
function chat(minutes: number, extra: Array<Partial<Message> & Pick<Message, "id" | "at">> = [], every = 60_000) {
  const talk = Array.from({ length: minutes }, (_, index) => ({ id: `talk-${index}`, at: START + index * every }));
  const rows = [...talk, ...extra].map((row): Message => ({ role: "bot", kind: "text", text: `Line ${row.id}`, ...row }));
  importThread(CHAT, rows, rows.at(-1)!.id);
}
const copyOf = (card: string, at: number, id = `copy-of-${card}`) =>
  ({ id, at, automation: { routineId: "r", runId: "run", name: "Check", trigger: "schedule" as const, executionThreadId: "work", scheduledFor: 0, needsYou: true as const, copyOf: card } });

/** Every step's lines read, and the copies found. */
function search(cards: Array<{ id: string; at: number }>) {
  const steps = [...cardLineSearch().copiesIn(CHAT, cards)];
  return { read: steps.map((step) => step.read), found: steps.flatMap((step) => step.copies.map((copy) => copy.id)) };
}

describe("looking for the lines that copy a run's cards", () => {
  it("finds each copy near its card's time and reads nothing of what was said between two cards", () => {
    chat(3_000, [copyOf("early", START + 100 * 60_000 + 1), copyOf("late", START + 2_900 * 60_000 + 1)]);
    const { read, found } = search([{ id: "late", at: START + 2_900 * 60_000 }, { id: "early", at: START + 100 * 60_000 }]);
    expect(found).toEqual(["copy-of-early", "copy-of-late"]);
    // An hour of lines before each card, for a clock that was set back, and the copy.
    expect(read.reduce((sum, lines) => sum + lines, 0)).toBeLessThanOrEqual(2 * 65);
  });

  it("finds a copy written up to an hour before its card, by a clock set back in between", () => {
    chat(200, [copyOf("card", START + 100 * 60_000 - HOUR + 1_000)]);
    expect(search([{ id: "card", at: START + 100 * 60_000 }]).found).toEqual(["copy-of-card"]);
  });

  it("looks for a card that was never copied to the end, a page at a time, and still finds the others", () => {
    chat(1_000, [copyOf("copied", START + 900 * 60_000)]);
    const { read, found } = search([{ id: "never", at: START + 100 * 60_000 }, { id: "copied", at: START + 899 * 60_000 }]);
    expect(found).toEqual(["copy-of-copied"]);
    expect(Math.max(...read)).toBeLessThanOrEqual(100);
    expect(read.reduce((sum, lines) => sum + lines, 0)).toBe(1_000 - 40 + 1);
  });

  it("reads lines written in the same moment once each", () => {
    chat(250, [copyOf("card", START)], 0);
    const { read, found } = search([{ id: "card", at: START }, { id: "never", at: START }]);
    expect(found).toEqual(["copy-of-card"]);
    expect(read).toEqual([100, 100, 51]);
  });

  it("ends where the chat has no line after the card, and with no card at all", () => {
    chat(10);
    expect(search([{ id: "card", at: START + 100 * HOUR }])).toEqual({ read: [], found: [] });
    expect(search([])).toEqual({ read: [], found: [] });
  });

  it("reads the cards of the conversations asked for a page at a time, each once, though many were asked in one moment", () => {
    const cards = (threadId: string, count: number) => {
      const rows = Array.from({ length: count }, (_, index): Message => ({ id: `${threadId}-${index}`, at: START + Math.floor(index / 40), role: "bot", kind: (["secret", "signin", "connector", "text"] as const)[index % 4]!, text: "Card" }));
      importThread(threadId, rows, rows.at(-1)!.id);
      return rows.filter((row) => row.kind !== "text").map((row) => row.id);
    };
    const asked = [...cards("work", 600), ...cards("other work", 8)];
    cards("unasked", 600);
    const steps = [...cardLineSearch().cardsIn(new Set(["work", "other work"]))];
    expect(steps.flatMap((step) => step.cards.map((card) => card.message.id)).sort()).toEqual(asked.sort());
    expect(steps.map((step) => step.read)).toEqual([100, 100, 100, 2, 100, 100, 100, 2, 100, 100, 100, 2]);
  });

  it("stops once the database is closed, in a chat or before the next one, and never opens it again", () => {
    chat(500);
    const search = cardLineSearch(), steps = search.copiesIn(CHAT, [{ id: "never", at: START }]);
    expect(steps.next().value).toMatchObject({ read: 100 });
    closeMessageDb();
    rmSync(join(DATA_DIR, "messages.db"));
    expect(() => steps.next()).toThrow();
    expect(() => search.copiesIn(CHAT, [{ id: "never", at: START }]).next()).toThrow();
    expect(() => search.cardsIn(new Set([CHAT])).next()).toThrow();
    expect(existsSync(join(DATA_DIR, "messages.db"))).toBe(false);
  });
});
