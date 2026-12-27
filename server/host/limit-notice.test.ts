import { expect, it } from "vitest";

import { personKey } from "../person-key.ts";
import { addServerLinePacks } from "../server-lines.ts";
import { createLimitNotice } from "./limit-notice.ts";
import type { Delivery } from "./person-inbox.ts";

const key = (email: string) => personKey({ id: "", email });
const limit = { period: "month" as const, resetsAt: Date.UTC(2027, 0, 1) };

function notice(people: Array<{ email: string; role: "owner" | "admin" | "member" }>, without: string[] = []) {
  const lines: Array<{ to: string; delivery: Delivery }> = [];
  const tell = createLimitNotice({
    people: () => people, language: (person) => (person === key("ben@acme.test") ? "de" : undefined),
    inbox: () => ({
      home: (person) => (without.map(key).includes(person) ? null : { bot: { id: `bot-${person}`, name: "MausBot" } }),
      deliver: (to, delivery) => lines.push({ to, delivery }),
    }),
  });
  return { tell, lines };
}

it("tells everyone who can raise the limit, each from their own MausBot in their own language, and nobody else", () => {
  addServerLinePacks({ de: { "server.limit.title": "Limit erreicht" } });
  const { tell, lines } = notice([{ email: "olive@acme.test", role: "owner" }, { email: "ben@acme.test", role: "admin" }, { email: "dana@acme.test", role: "member" }]);
  expect(tell(limit)).toBe(true);
  expect(lines.map((line) => line.to)).toEqual([key("olive@acme.test"), key("ben@acme.test")]);
  expect(lines[0]!.delivery).toEqual({
    kind: "notice", from: { name: "MausBot", botId: `bot-${key("olive@acme.test")}` }, notify: "spend", title: "Limit reached",
    text: "The team's limit is reached, so bots have stopped. They start again on Jan 1, or when you raise it on the Team page.",
  });
  expect(lines[1]!.delivery.title).toBe("Limit erreicht");
});

it("says so when it reached nobody", () => {
  expect(notice([{ email: "dana@acme.test", role: "member" }]).tell(limit)).toBe(false);
  expect(notice([{ email: "olive@acme.test", role: "owner" }], ["olive@acme.test"]).tell(limit)).toBe(false);
});
