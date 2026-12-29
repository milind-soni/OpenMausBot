import { beforeEach, describe, expect, it } from "vitest";
import type { CustomerBot } from "../../shared/customers";
import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { activityLine, botProblem, customerAccess, failureWords, refusalWords, withPlainNames, type ShownCustomers } from "./customers";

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

it("doesn't say that no message came while the first one waits for its answer", () => {
  const now = Date.now(), week = 7 * 86_400_000;
  const line = (over: Partial<CustomerBot>) => activityLine([bot(over)], now).replaceAll("\u00a0", " ");
  expect(line({ lastActivityAt: now })).toBe("0 answered · now");
  expect(line({ waiting: 1, lastActivityAt: now - week })).toMatch(/^0 answered · 1 waiting for your OK · /);
  expect(line({ lastActivityAt: now - week + 1 })).toMatch(/^0 answered · /);
  expect(line({ lastActivityAt: now - week })).toMatch(/^No messages in 7 days · /);
});

it("tells bots with one name apart by the start of their IDs, or by all of it where that is the same", () => {
  const names = (...bots: [id: string, name: string][]) => {
    const view = { shown: true, customers: [{ id: "north", bots: bots.map(([botId, name]) => bot({ botId, name })) }] } as unknown as ShownCustomers;
    return (withPlainNames(view) as ShownCustomers).customers[0]!.bots.map((one) => one.name);
  };
  const first = "aebe5243-ef5b-4f76-ac7a-cd10548cc010", second = "05828842-dc03-495d-90b3-e9ab4cd17c31";
  expect(names([first, "Piper"], [second, "Piper"], ["alma", "Alma"])).toEqual(["Piper (aebe5243)", "Piper (05828842)", "Alma"]);
  expect(names([first, "Piper"], [second, "\u200ePiper"])).toEqual(["Piper (aebe5243)", "Piper (05828842)"]);
  expect(names([first, "Piper"], [first.replace("c010", "c011"), "Piper"])).toEqual([`Piper (${first})`, `Piper (${first.replace("c010", "c011")})`]);
  expect(names([first, "Piper"], [second, "Alma"])).toEqual(["Piper", "Alma"]);
});

describe("why something did not work", () => {
  const refused = (body: Record<string, unknown>) => refusalWords(new ApiError("refused", 409, body));

  it("is in plain words for a refusal, never the server's code", () => {
    expect(refused({ error: "refused", words: "name must fit on one line" })).toBe("name must fit on one line");
    expect(refused({ error: "left_behind", bot: "\u202ePiper" })).toBe("The customer wasn't added, but the new bot Piper is still here. Delete it in the app, then try again.");
    for (const error of ["nothing_to_change", "admin_origin_required", "not_used_here", "forbidden"]) expect(refused({ error }), error).toBe("This has changed meanwhile. Reload the page.");
    for (const error of ["a_new_code", "toString"]) expect(refused({ error })).toBe("That didn't work. Try again.");
  });

  it("never says that nothing happened when no answer of the server's came", () => {
    for (const lost of [new TypeError("Failed to fetch"), new DOMException("timed out", "TimeoutError"), new Error("answer cut off"), new ApiError("502 Bad Gateway", 502, {}), new ApiError("502 Bad Gateway", 502)]) {
      expect(refusalWords(lost)).toBe("The server's answer didn't arrive, so this may have been done. Look at the customer before you try again.");
      expect(refusalWords(lost, "other words")).toBe("other words");
    }
    expect(refusalWords(new ApiError("refused", 409, { error: "busy" }), "other words")).toBe("The bot is busy. Try again in a moment.");
  });

  it("names what keeps a bot from answering before what its last chat ran into", () => {
    expect(botProblem(on)).toBeNull();
    for (const lastFailure of ["provider_limit", "spend_cap", "usage_limit"]) expect(botProblem(bot({ lastFailure }))).toBe("Last failure: A usage or spending limit was reached.");
    expect(botProblem({ ...held, lastFailure: "timeout" })).toBe("Its keys no longer work. Turning it on makes new ones.");
    expect(botProblem(bot({ state: "hold", blocked: "missing_journal" }))).toBe("Its history is missing on this server. Turning it on starts a new one, with new keys.");
    expect(botProblem(bot({ unavailable: true, lastFailure: "timeout" }))).toBe("Its AI can't answer customers. Choose another model for this bot.");
    expect(failureWords("some_new_failure")).toBe("Something went wrong on the server. Its log says more.");
  });
});
