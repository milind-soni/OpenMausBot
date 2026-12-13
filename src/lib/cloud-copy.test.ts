import { beforeEach, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import { LINE_NAMES, copyLine, copyPreviewLine, copyResultLines } from "./cloud-copy";

beforeEach(() => { setLocale("en"); });

const done = { phase: "done" as const, at: 1, wereOn: ["Morning brief", "Deploy hook"], wereOnMore: 0, signIns: ["linear"], theirs: ["Nova", "openrouter"], filesKept: 2, left: [{ label: "Juno", error: "My Cloud said: no room" }] };

it("says how a copy goes: on its way with how far, being checked, and stopped with why", () => {
  expect(copyLine({ phase: "offer" })).toBeNull();
  expect(copyLine({ phase: "copying", step: "copy" })).toEqual({ kind: "sending", text: "Copying your bots to My Cloud…", extra: [] });
  expect(copyLine({ phase: "copying", step: "copy", progress: { done: 2, total: 9 } })!.text).toBe("Copying your bots to My Cloud… 2 of 9");
  expect(copyLine({ phase: "copying", step: "chats", progress: { done: 34, total: 120 } })!.text).toBe("Copying your chats to My Cloud… 34 of 120");
  expect(copyLine({ phase: "copying", step: "check" })!.text).toBe("Checking what arrived on My Cloud…");
  expect(copyLine({ phase: "failed", at: 1, error: "My Cloud did not answer." })).toEqual({ kind: "failed", text: "The copy to My Cloud stopped: My Cloud did not answer. Nothing changed on this computer.", extra: [] });
  expect(copyLine({ phase: "failed", at: 1, error: "" })!.text).toBe("The copy to My Cloud stopped. Nothing changed on this computer.");
});

it("a finished copy names the automations that are on here, the sign-ins that stayed, and what did not arrive", () => {
  const line = copyLine(done)!;
  expect(line.text).toBe("Your bots are copied to My Cloud. Nothing changed on this computer.");
  expect(line.extra).toEqual([
    "Automations arrive switched off on My Cloud. These are on here: Morning brief and Deploy hook.",
    "These stay signed in on this computer only: linear. Sign in to them on My Cloud when you need them there.",
    "These were different on My Cloud and were left as they are there: Nova and openrouter.",
    "2 files were different on My Cloud. Both versions are there now.",
    "These didn't arrive yet. Copy again to send them: Juno: My Cloud said: no room",
  ]);
  expect(copyLine({ ...done, wereOn: [], signIns: [], theirs: [], filesKept: 0, left: [] })!.extra).toEqual([]);
});

it("the line names a few automations and counts the rest; Settings names every one it was given", () => {
  const wereOn = Array.from({ length: 8 }, (_, i) => `Routine ${i + 1}`);
  const [line] = copyResultLines({ wereOn, wereOnMore: 4, signIns: [], theirs: [], filesKept: 0, left: [] }, LINE_NAMES);
  expect(line).toBe("Automations arrive switched off on My Cloud. These are on here: Routine 1, Routine 2, Routine 3, Routine 4, and Routine 5, and 7 more.");
  const [all, file] = copyResultLines({ wereOn, wereOnMore: 0, signIns: [], theirs: [], filesKept: 1, left: [] });
  expect(file).toBe("1 file was different on My Cloud. Both versions are there now.");
  expect(all).toContain("Routine 8");
  expect(all).not.toContain("more");
});

it("the offer says in one line what a copy would carry now, and nothing when this computer can't count", () => {
  expect(copyPreviewLine({ bots: 3, chats: 41, automations: 5 })).toBe("To copy now: bots 3, chats 41, automations 5.");
  expect(copyPreviewLine(null)).toBeNull();
  expect(copyPreviewLine({ bots: 0, chats: 0, automations: 0 })).toBeNull();
  expect(copyPreviewLine({ bots: 0, chats: 2, automations: 0 })).toBe("To copy now: bots 0, chats 2, automations 0.");
});

it("says once that this computer has two logins of one account, and that My Cloud's own 1Password choices were replaced", () => {
  expect(copyResultLines({ wereOn: [], wereOnMore: 0, signIns: [], theirs: [], filesKept: 0, left: [], twins: ["app.ex.test"], onePasswordReplaced: true })).toEqual([
    "This computer has two logins for one account on app.ex.test. Both were copied as they are.",
    "My Cloud's 1Password vault and item choices, kept from when 1Password was disconnected there, were replaced by this computer's.",
  ]);
});
