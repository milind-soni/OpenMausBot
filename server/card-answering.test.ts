import { describe, expect, it, vi } from "vitest";

import { createCardAnswering } from "./card-answering.ts";
import type { Message } from "./store.ts";

function setup() {
  const ask = () => ({ id: "ask", role: "bot", kind: "options", at: 1, card: { title: "Run it?", requestId: "request", options: [] } }) as unknown as Message;
  const threads: Record<string, Message> = { thread: ask(), other: ask() };
  const answering = createCardAnswering<string>({
    store: () => ({
      messagesFor: (threadId: string) => [threads[threadId]!],
      patchMessage: (threadId: string, _id: string, patch: Partial<Message>) => Object.assign(threads[threadId]!, patch),
    }),
    answererFor: (person) => ({ kind: "session", name: person, person }),
    personFor: (person) => person,
    withActor: (_person, work) => work(),
  });
  return { ...answering, card: (threadId = "thread") => threads[threadId]!.card!, settle: (answered: string) => { threads.thread!.card = { ...threads.thread!.card!, answered }; } };
}

describe("who is answering a card", () => {
  it("keeps the person whose answer is on its way when a second answer overlaps it", async () => {
    const { answeringCardAs, cardAnswerer, card, settle } = setup();
    let deliver!: () => void;
    const first = answeringCardAs("ada", "thread", "request", async () => {
      await new Promise<void>((resolve) => { deliver = resolve; });
      settle("Allow");
    });
    const during = vi.fn(async () => { expect(cardAnswerer(card())).toBe("ada"); });
    await answeringCardAs("bob", "thread", "request", during);
    expect(during).toHaveBeenCalledOnce();
    expect(cardAnswerer(card()), "the end of the second answer leaves the first in place").toBe("ada");
    deliver();
    await first;
    expect(card().answeredBy).toEqual({ kind: "session", name: "ada", person: "ada" });
  });

  it("keeps two threads apart when an engine uses one request ID in both", async () => {
    const { answeringCardAs, cardAnswerer, card } = setup();
    let deliver!: () => void;
    const first = answeringCardAs("ada", "thread", "request", () => new Promise<void>((resolve) => { deliver = resolve; }));
    await answeringCardAs("bob", "other", "request", async () => {
      expect(cardAnswerer(card())).toBe("ada");
      expect(cardAnswerer(card("other"))).toBe("bob");
      deliver();
      await first;
      expect(cardAnswerer(card("other")), "the first thread's answer ends").toBe("bob");
    });
    expect(cardAnswerer(card("other"))).toBeUndefined();
  });

  it("forgets the person when the answer fails", async () => {
    const { answeringCardAs, cardAnswerer, card } = setup();
    await expect(answeringCardAs("ada", "thread", "request", async () => { throw new Error("socket closed"); })).rejects.toThrow("socket closed");
    expect(cardAnswerer(card())).toBeUndefined();
    await answeringCardAs("bob", "thread", "request", async () => { expect(cardAnswerer(card())).toBe("bob"); });
  });
});
