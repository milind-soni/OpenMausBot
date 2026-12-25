import { beforeEach, describe, expect, it } from "vitest";
import type { CustomerBot } from "../../shared/customers";
import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { activityLine, botProblem, customerAccess, failureWords, refusalWords } from "./customers";

beforeEach(() => setLocale("en"));

const bot = (over: Partial<CustomerBot> = {}): CustomerBot => ({ botId: "piper", name: "Piper", state: "on", answers: 0, failures: 0, waiting: 0, ...over });
const on = bot(), off = bot({ state: "off", paused: true }), held = bot({ state: "hold", blocked: "recovery_required" }), heldOff = { ...held, paused: true as const };

it("gives a customer one word: stopped once any bot of it was stopped and none answers", () => {
  expect([[on, on], [on, off], [on, held], [off, off], [off, held], [held, heldOff], [held, held]].map(customerAccess))
    .toEqual(["on", "partly", "partly", "off", "off", "off", "hold"]);
});

it("breaks a line only between its parts, and never puts the dot first on the next one", () => {
  const now = Date.now();
  const line = activityLine([bot({ answers: 40, failures: 1, lastActivityAt: now - 7_200_000 }), bot({ answers: 2, waiting: 3, lastActivityAt: now - 86_400_000 })], now);
  expect(line.replaceAll("\u00a0", " ")).toBe("42 answered · 1 failed · 3 waiting for your OK · 2 hours ago");
  expect(line.split(" ").map((part) => part.endsWith("\u00a0·"))).toEqual([true, true, true, false]);
  expect(activityLine([bot()]).replaceAll("\u00a0", " ")).toBe("No messages in 7 days");
});

describe("why something did not work", () => {
  const refused = (body: Record<string, unknown>) => refusalWords(new ApiError("refused", 409, body));

  it("is in plain words for a refusal, never the server's code", () => {
    expect(refused({ error: "refused", words: "name must fit on one line" })).toBe("name must fit on one line");
    expect(refused({ error: "left_behind", bot: "\u202ePiper" })).toBe("The customer wasn't added, but the new bot Piper is still here. Delete it in the app, then try again.");
    expect(refused({ error: "nothing_to_change" })).toBe("This has changed meanwhile. Reload the page.");
    for (const body of [{ error: "a_new_code" }, { error: "toString" }, {}]) expect(refused(body)).toBe("That didn't work. Try again.");
    expect(refusalWords(new TypeError("Failed to fetch"))).toBe("That didn't work. Try again.");
  });

  it("names what keeps a bot from answering before what its last chat ran into", () => {
    expect(botProblem(on)).toBeNull();
    expect(botProblem(bot({ lastFailure: "provider_limit" }))).toBe("Last failure: A usage or spending limit was reached.");
    expect(botProblem({ ...held, lastFailure: "timeout" })).toBe("Its keys no longer work. Turning it on makes new ones.");
    expect(botProblem(bot({ state: "hold", blocked: "missing_journal" }))).toBe("Its history is missing on this server. Turning it on starts a new one, with new keys.");
    expect(botProblem(bot({ unavailable: true, lastFailure: "timeout" }))).toBe("Its AI can't answer customers. Choose another model for this bot.");
    expect(failureWords("some_new_failure")).toBe("Something went wrong on the server. Its log says more.");
  });
});
