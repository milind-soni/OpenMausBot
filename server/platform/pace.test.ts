import { expect, it } from "vitest";
import { PlatformError } from "./actions.ts";
import { createPace, MESSAGES_PER_BOT, MESSAGES_PER_USER } from "./pace.ts";

function fixture() {
  let clock = 1_000_000;
  const pace = createPace(() => clock);
  return {
    tick(ms: number) { clock += ms; },
    /** The seconds a refused message has to wait; 0 when it was taken. */
    send(subject: string, bot = "bot") {
      try { pace.count(bot, subject); } catch (error) {
        if (!(error instanceof PlatformError)) throw error;
        expect([error.status, error.message]).toEqual([429, "rate_limited"]);
        return error.detail?.retryAfter;
      }
      return 0;
    },
  };
}
const times = <T>(count: number, act: (at: number) => T) => Array.from({ length: count }, (_, at) => act(at));

it("takes ten messages a minute from each user and says when the next one may come", () => {
  const f = fixture();
  expect(times(MESSAGES_PER_USER, () => { const wait = f.send("ann"); f.tick(1_000); return wait; })).toEqual(times(MESSAGES_PER_USER, () => 0));
  expect(f.send("ann")).toBe(50);
  expect(f.send("bob")).toBe(0);
  expect(f.send("ann", "another bot")).toBe(0);
  f.tick(49_001);
  expect(f.send("ann")).toBe(1);
  f.tick(999);
  expect([f.send("ann"), f.send("ann")]).toEqual([0, 1]);
});

it("takes 120 messages a minute for one bot, and counts a refused message for nobody", () => {
  const f = fixture();
  for (const user of times(MESSAGES_PER_BOT / MESSAGES_PER_USER - 1, at => `user-${at}`)) times(MESSAGES_PER_USER, () => expect(f.send(user)).toBe(0));
  f.tick(30_000);
  times(MESSAGES_PER_BOT, () => expect(f.send("user-0")).toBe(30));
  times(MESSAGES_PER_USER, () => expect(f.send("ann")).toBe(0));
  times(MESSAGES_PER_BOT, () => expect(f.send("bob")).toBe(30));
  expect(f.send("ann")).toBe(60);
  expect(f.send("bob", "another bot")).toBe(0);
  f.tick(30_000);
  expect(times(MESSAGES_PER_USER + 1, () => f.send("bob"))).toEqual([...times(MESSAGES_PER_USER, () => 0), 60]);
});

it("keeps taking messages after the clock was set back", () => {
  const f = fixture();
  times(MESSAGES_PER_USER, () => f.send("ann"));
  f.tick(-3_600_000);
  expect(f.send("ann")).toBe(0);
});
