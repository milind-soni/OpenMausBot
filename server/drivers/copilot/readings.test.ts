// When GitHub Copilot is asked about its account again, and who gets which answer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountReading } from "./account.ts";
import { AccountReadings, canRun } from "./readings.ts";
import { copilotError } from "./sdk.ts";

const reading = (more: Partial<AccountReading> = {}): AccountReading =>
  ({ version: "1.0.129", signedIn: true, ownLogin: true, login: "octo", models: { default: "auto", options: [] }, limits: [], ...more });

type Answer = { resolve(reading: AccountReading): void; reject(error: Error): void };
let checks: Answer[];
let readings: AccountReadings;
/** What Copilot keeps of its logins. */
let saved: string;

beforeEach(() => {
  vi.useFakeTimers();
  checks = [];
  saved = "octo";
  readings = new AccountReadings(() => new Promise((resolve, reject) => { checks.push({ resolve, reject }); }), () => saved);
});
afterEach(() => { vi.useRealTimers(); });

async function answered(settle: (answer: Answer) => void) {
  const outcome = readings.read({});
  settle(checks.at(-1)!);
  return outcome;
}

describe("what is known about the Copilot account", () => {
  it("comes from one check for all who ask at once", async () => {
    const asked = [readings.read({}), readings.read({}), readings.soon({})];
    checks[0].resolve(reading());
    expect((await Promise.all(asked)).map((outcome) => outcome?.reading?.login)).toEqual(["octo", "octo", "octo"]);
    expect(checks).toHaveLength(1);
  });

  it.each([
    ["an account that is signed in", (answer: Answer) => answer.resolve(reading()), 5 * 60_000],
    ["a missing sign-in", (answer: Answer) => answer.resolve(reading({ signedIn: false, models: undefined })), 60_000],
    ["an account without Copilot", (answer: Answer) => answer.resolve(reading({ noCopilot: { canSignUp: true } })), 60_000],
    ["models that did not come", (answer: Answer) => answer.resolve(reading({ models: undefined, unlisted: { failure: "other", message: "" } })), 15_000],
    ["a check that failed", (answer: Answer) => answer.reject(copilotError("timed_out", "late")), 15_000],
  ])("is asked again in time: %s", async (_case, settle, goodForMs) => {
    await answered(settle);
    vi.advanceTimersByTime(goodForMs - 1);
    void readings.read({});
    expect(checks).toHaveLength(1);
    vi.advanceTimersByTime(1);
    void readings.read({});
    expect(checks).toHaveLength(2);
  });

  it("is asked again at once for a fresher answer, and after a sign-in", async () => {
    await answered((answer) => answer.resolve(reading()));
    vi.advanceTimersByTime(5_000);
    void readings.read({}, 5_000);
    expect(checks).toHaveLength(2);
    readings.forget();
    void readings.read({});
    expect(checks).toHaveLength(3);
  });

  it("does with a check of the last seconds when it is asked anew, running or done", async () => {
    const running = readings.read({});
    vi.advanceTimersByTime(4_000);
    readings.forget(5_000);
    void readings.read({});
    checks[0].resolve(reading());
    await running;
    vi.advanceTimersByTime(4_000);
    readings.forget(5_000);
    void readings.read({});
    expect(checks).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    readings.forget(5_000);
    void readings.read({});
    expect(checks).toHaveLength(2);
  });

  it("is asked again at once when a terminal signed Copilot in, out or over to another account", async () => {
    await answered((answer) => answer.resolve(reading()));
    saved = "hubot";
    void readings.read({});
    void readings.read({});
    expect(checks).toHaveLength(2);
  });

  it("never goes back to a check from before the sign-in, however late it ends", async () => {
    const before = readings.read({});
    readings.forget();
    const after = readings.read({});
    checks[1].resolve(reading({ login: "hubot" }));
    await after;
    checks[0].resolve(reading({ signedIn: false }));
    await before;
    expect(readings.last?.reading).toMatchObject({ signedIn: true, login: "hubot" });
  });

  it("keeps a status read waiting for three seconds at most, and for eight when the last answer no longer counts", async () => {
    const first = readings.soon({});
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await first).toBeNull();
    checks[0].resolve(reading());
    await readings.read({});
    vi.advanceTimersByTime(5 * 60_000);
    const old = readings.soon({});
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await old)?.reading?.login).toBe("octo");

    readings.forget();
    const answer = vi.fn();
    void readings.soon({}).then(answer);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(answer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toHaveBeenCalledWith({ reading: reading() });
  });
});

it("holds a turn back only when the account clearly cannot run one", () => {
  expect(canRun({ error: copilotError("timed_out", "late") })).toBe(true);
  expect(canRun({ reading: reading({ models: undefined, unlisted: { failure: "other", message: "" } }) })).toBe(true);
  expect(canRun({ reading: reading({ signedIn: false, models: undefined }) })).toBe(false);
  expect(canRun({ reading: reading({ noCopilot: { canSignUp: false }, models: undefined }) })).toBe(false);
  expect(canRun({ reading: reading({ signedIn: false }) })).toBe(true);
});
