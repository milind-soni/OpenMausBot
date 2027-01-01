import { describe, expect, it } from "vitest";

import { agentRoutine, listTriggers, parseTriggerRequest, triggerTarget } from "./trigger-tools.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import type { WebhookTrigger } from "./webhooks.ts";
import type { AppTrigger } from "../shared/app-triggers.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK, redactSecretsInText } from "./redact.ts";

const now = Date.parse("2026-10-17T10:00:00Z");
const webhookBase = "https://bots.example.com";
const routine = (id: string, botId: string, prompt = "Summarize the inbox."): Routine => ({
  id, name: `Routine ${id}`, prompt, target: "bot", botId, runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30, nextRunAt: now + 3_600_000, createdAt: now, updatedAt: now,
});
const webhook = (id: string, botId: string): WebhookTrigger => ({
  id, endpointId: `wh_${id}`, name: `Hook ${id}`, prompt: "Draft a reply.", botId, runOn: "maus", enabled: true,
  createdAt: now, updatedAt: now, deliveryCount: 2, lastReceivedAt: now - 60_000,
});
const run = (id: string, routineId: string, botId: string, output = "done"): RoutineRun => ({
  id, routineId, routineName: routineId, target: "bot", botId, runOn: "maus", scheduledFor: now, status: "completed", manual: false, output, createdAt: now,
});

describe("listTriggers", () => {
  it("shows a blocked reset without promising a run or disclosing unrelated host paths", () => {
    const item: Routine = { ...routine("r1", "bot-a"), schedule: { type: "limit_reset", engine: "claude", at: null, repeat: "once" }, nextRunAt: null, warning: "private path" };
    expect(agentRoutine(item).schedule).toMatchObject({ at: expect.stringContaining("not known yet") });
    expect(agentRoutine({ ...item, resetWarning: "Choose a time" }).schedule).toMatchObject({ at: "Choose a time" });
  });

  it("tells a bot a routine was switched off for failing, with how many runs and the last error", () => {
    const paused: Routine = { ...routine("r1", "bot-a"), enabled: false, nextRunAt: null, pausedForFailures: { runs: 10, at: Date.UTC(2027, 0, 1), error: "MCP server could not start" } };
    expect(agentRoutine(paused)).toMatchObject({ enabled: false, pausedForFailures: { runs: 10, at: "2027-01-01T00:00:00.000Z", lastError: "MCP server could not start" } });
    expect(agentRoutine(routine("r1", "bot-a"))).not.toHaveProperty("pausedForFailures");
  });

  it.each(["schedule", "webhook", "app_event"])("reads complete %s instructions only for an owned trigger id", (kind) => {
    const prompt = "Review the queue.\n".repeat(250) + "Keep this final instruction.";
    const input = {
      botId: "bot-a", routines: kind === "schedule" ? [routine("r1", "bot-a", prompt)] : [],
      webhooks: kind === "webhook" ? [{ ...webhook("r1", "bot-a"), prompt }] : [],
      appTriggers: kind === "app_event" ? [{ id: "r1", botId: "bot-a", prompt, name: "Mail", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", delivery: "poll" } as AppTrigger] : [],
      runs: [], timeZone: "UTC", webhookBase, now,
    };
    const preview = listTriggers(input).triggers![0]!;
    expect(preview.instructionsTruncated).toBe(true);
    expect(prompt.startsWith(preview.instructions)).toBe(true);
    expect(preview.instructions.length).toBeLessThan(prompt.length);
    const full = listTriggers({ ...input, triggerId: "r1" }).trigger!;
    expect(full).toMatchObject({ instructions: prompt, instructionsTruncated: false, instructionsRedacted: false });
    expect(listTriggers({ ...input, triggerId: "r1", botId: "bot-b" })).not.toHaveProperty("trigger");
  });

  it("tells the bot what to ask for when the account of an app-event trigger can't be used", () => {
    const needs = (problem: AppTrigger["problem"]) => (listTriggers({
      botId: "bot-a", routines: [], webhooks: [], runs: [], timeZone: "UTC", webhookBase, now,
      appTriggers: [{ id: "a1", botId: "bot-a", prompt: "Draft a reply.", name: "Mail", app: "gmail", appName: "Gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", delivery: "poll", problem } as AppTrigger],
    }).triggers![0] as { problem?: string }).problem;
    expect(needs({ kind: "reconnect", at: now })).toContain("ask the person to reconnect it");
    expect(needs({ kind: "reconnect", at: now, chooseAccount: true })).toContain("Ask the person which other account to use, then change this trigger's account.");
  });

  it("tells the bot which apps a scheduled trigger needs are signed out", () => {
    const problem = (signedOut?: Routine["signedOut"]) => (agentRoutine({ ...routine("r1", "bot-a"), ...(signedOut ? { signedOut } : {}) }) as { problem?: string }).problem;
    expect(problem()).toBeUndefined();
    expect(problem([{ app: "gmail", name: "Gmail", at: now }, { app: "github", name: "GitHub", at: now }]))
      .toBe("Gmail needs to be reconnected; ask the person to reconnect it in Connected apps. GitHub needs to be reconnected; ask the person to reconnect it in Connected apps.");
  });

  it("redacts the entire detailed instruction text, including held secrets beyond the preview", () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const prompt = "Keep checking.\n".repeat(250) + `Use ${secret} and fixture-password.`;
    const remove = addHeldSecretScrubber(text => text.replaceAll("fixture-password", "••••••"));
    try {
      const input = { botId: "bot-a", routines: [routine("r1", "bot-a", prompt)], webhooks: [], runs: [], timeZone: "UTC", webhookBase, now };
      const full = listTriggers({ ...input, triggerId: "r1" }).trigger!;
      expect(full).toMatchObject({ instructions: redactSecretsInText(prompt), instructionsTruncated: false, instructionsRedacted: true });
      expect(JSON.stringify(full)).not.toContain(secret);
      expect(JSON.stringify(full)).not.toContain("fixture-password");
      expect(listTriggers(input).triggers![0]!.instructionsRedacted).toBe(true);
    } finally { remove(); }
  });

  it("gives a script's code and args with their secrets hidden, saying so, and keeps the saved script whole", () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
    const code = `const r = await fetch("https://api.github.com/x", { headers: { authorization: "Bearer ${secret}" } }); return;`;
    const scripted = { ...routine("r1", "bot-a"), script: { code, args: { token: secret, repo: "web" }, sha256: "a".repeat(64), uses: ["fetch"] } };
    const full = listTriggers({ botId: "bot-a", routines: [scripted], webhooks: [], runs: [], timeZone: "UTC", webhookBase, now, triggerId: "r1" }).trigger! as unknown as { script: { code: string; args: { repo: string }; redacted?: string } };
    expect(JSON.stringify(full)).not.toContain(secret);
    expect(full.script).toMatchObject({ args: { repo: "web" }, redacted: expect.stringContaining("hidden here") });
    expect(full.script.code).toContain("https://api.github.com/x");
    expect(scripted.script.code).toContain(secret);
    const plain = listTriggers({ botId: "bot-a", routines: [{ ...scripted, script: { ...scripted.script, code: "return;", args: { repo: "web" } } }], webhooks: [], runs: [], timeZone: "UTC", webhookBase, now, triggerId: "r1" }).trigger! as unknown as { script: object };
    expect(plain.script).not.toHaveProperty("redacted");
  });

  it("scrubs a stored run for its own bot only", () => {
    const remove = addHeldSecretScrubber((text, botId) => botId === "bot-a" ? text.replaceAll("cherry", HELD_SECRET_MASK) : text);
    try {
      const runA = run("x1", "r1", "bot-a", "The word is cherry.");
      const runB = run("x2", "r2", "bot-b", "The word is cherry.");
      const listedA = listTriggers({ botId: "bot-a", routines: [routine("r1", "bot-a")], webhooks: [], runs: [runA, runB], timeZone: "UTC", webhookBase, now });
      const listedB = listTriggers({ botId: "bot-b", routines: [routine("r2", "bot-b")], webhooks: [], runs: [runA, runB], timeZone: "UTC", webhookBase, now });
      expect(JSON.stringify(listedA)).not.toContain("cherry");
      expect(JSON.stringify(listedB)).toContain("The word is cherry.");
    } finally { remove(); }
  });

  it("lists only the bot's own schedules and webhooks, each with its kind, and scrubs credentials", () => {
    const listed = listTriggers({
      botId: "bot-a", routines: [routine("r1", "bot-a", "Use token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 to check."), routine("r2", "bot-b")],
      webhooks: [webhook("w1", "bot-a"), webhook("w2", "bot-b")], runs: [run("x1", "w1", "bot-a")], timeZone: "Asia/Kolkata", webhookBase, now,
    });
    expect(listed).toMatchObject({ now: "2026-10-17T10:00:00.000Z", timeZone: "Asia/Kolkata" });
    expect(listed.triggers!.map((trigger) => [trigger.id, trigger.kind])).toEqual([["r1", "schedule"], ["w1", "webhook"]]);
    expect(JSON.stringify(listed)).not.toContain("sk-ant-api03");
    expect(listed.triggers![1]).toMatchObject({ calls: 2, latestRun: { id: "x1", status: "completed" } });
    // A listing never carries the address; the bot asks for it with include_address.
    expect(JSON.stringify(listed.triggers![1])).toContain("call trigger_info with this trigger_id and include_address");
    expect(listed.triggers![1]).not.toHaveProperty("address");
    expect(listed.triggers![0]).toMatchObject({ schedule: { type: "weekly", time: "09:00", weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"] } });
  });

  it.each([
    ["http://127.0.0.1:8800", " Only scripts and apps on the computer running OpenMausBot can send to this address."],
    ["http://192.168.1.20:8800", " Only devices on the same network as the computer running OpenMausBot can send to this address."],
    ["https://bots.example.com", ""],
  ])("at %s, says who can send to a webhook only when an outside service can't", (base, senders) => {
    const input = { botId: "bot-a", routines: [], webhooks: [webhook("w1", "bot-a")], runs: [], timeZone: "UTC", webhookBase: base, now };
    const paste = "When another app sends something to its address. For the address to paste into that app's setup, call trigger_info with this trigger_id and include_address; the person also has Copy address on the Automations page.";
    const outside = " GitHub, Stripe and other services on the internet cannot reach it: never set it up there or tell the person to, and say so plainly if that is what they want.";
    for (const shown of [listTriggers(input).triggers![0], listTriggers({ ...input, triggerId: "w1" }).trigger]) {
      const { when } = shown as { when: string };
      if (senders) expect(when.startsWith(paste + senders + outside), when).toBe(true);
      else expect(when).toBe(paste);
    }
  });

  it("says for every kind whether its runs continue one conversation", () => {
    const listed = listTriggers({
      botId: "bot-a", routines: [{ ...routine("r1", "bot-a"), sameConversation: true }],
      webhooks: [{ ...webhook("w1", "bot-a"), sameConversation: true }, webhook("w2", "bot-a")],
      appTriggers: [
        { id: "a1", botId: "bot-a", prompt: "Sort mail.", name: "Mail", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", delivery: "poll", sameConversation: true } as AppTrigger,
        { id: "a2", botId: "bot-a", prompt: "Sort mail.", name: "Mail 2", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", delivery: "poll" } as AppTrigger,
      ],
      runs: [], timeZone: "UTC", webhookBase, now,
    });
    expect(Object.fromEntries(listed.triggers!.map((trigger) => [trigger.id, trigger.sameConversation])))
      .toEqual({ r1: true, w1: true, w2: false, a1: true, a2: false });
  });

  it("gives one trigger with its recent fires, and says plainly when the id is not the bot's", () => {
    const runs = Array.from({ length: 12 }, (_, index) => run(`run-${index}`, "r1", "bot-a", `report ${index}`));
    const one = listTriggers({ botId: "bot-a", triggerId: "r1", routines: [routine("r1", "bot-a")], webhooks: [], runs, timeZone: "UTC", webhookBase, now });
    expect(one.trigger).toMatchObject({ id: "r1", kind: "schedule" });
    expect(one.trigger!.recentFires).toHaveLength(10);
    expect(listTriggers({ botId: "bot-b", triggerId: "r1", routines: [routine("r1", "bot-a")], webhooks: [], runs, timeZone: "UTC", webhookBase, now }).error)
      .toContain("No trigger with that id belongs to this bot");
  });

  it("does not show a moved routine's runs from its previous bot", () => {
    const runs = [run("x1", "r1", "bot-a", "new bot output"), run("x0", "r1", "bot-b", "old bot output")];
    const one = listTriggers({ botId: "bot-a", triggerId: "r1", routines: [routine("r1", "bot-a")], webhooks: [], runs, timeZone: "UTC", webhookBase, now });
    expect(one.trigger!.recentFires!.map((fire) => fire.id)).toEqual(["x1"]);
    expect(JSON.stringify(one)).not.toContain("old bot output");
  });
});

describe("parseTriggerRequest", () => {
  const source = { fromBotId: "bot-a", fromThreadId: "thread-a" };
  const isSchedule = (id: string) => id.startsWith("r") ? "schedule" as const : id.startsWith("a") ? "app" as const : "webhook" as const;

  it("passes membership separately for schedule creation and edits only", () => {
    const botIds = ["bot-a", "bot-b"];
    const edit = { ...source, action: "update", changes: {}, botIds };
    expect(parseTriggerRequest({ ...source, action: "create", kind: "schedule", routine: {}, botIds }, isSchedule))
      .toMatchObject({ ok: true, proposal: { action: "create", botIds } });
    expect(parseTriggerRequest({ ...edit, triggerId: "r1", botIds: [] }, isSchedule))
      .toMatchObject({ ok: true, proposal: { action: "update", changes: {}, botIds: [] } });
    for (const triggerId of ["a1", "w1"]) {
      expect(parseTriggerRequest({ ...edit, triggerId }, isSchedule).ok).toBe(false);
    }
    expect(parseTriggerRequest({ ...source, action: "pause", triggerId: "r1", botIds }, isSchedule).ok).toBe(false);
  });

  it("routes a create by its kind and a change by whose id it is", () => {
    expect(parseTriggerRequest({ ...source, action: "create", kind: "schedule", routine: { name: "x" } }, isSchedule))
      .toMatchObject({ ok: true, kind: "schedule", proposal: { action: "create", routine: { name: "x" } } });
    expect(parseTriggerRequest({ ...source, action: "create", kind: "webhook", webhook: { name: "x" } }, isSchedule))
      .toMatchObject({ ok: true, kind: "webhook", operation: { action: "create", webhook: { name: "x" } } });
    expect(parseTriggerRequest({ ...source, action: "pause", triggerId: "r1" }, isSchedule))
      .toMatchObject({ ok: true, kind: "schedule", proposal: { action: "pause", routineId: "r1" } });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "w1", changes: { name: "y" } }, isSchedule))
      .toMatchObject({ ok: true, kind: "webhook", operation: { action: "update", webhookId: "w1", changes: { name: "y" } } });
    expect(parseTriggerRequest({ ...source, action: "create", kind: "app", trigger: { name: "x" } }, isSchedule))
      .toMatchObject({ ok: true, kind: "app", operation: { action: "create", trigger: { name: "x" } } });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "a1", changes: { filter: { from: "acme" } } }, isSchedule))
      .toMatchObject({ ok: true, kind: "app", operation: { action: "update", triggerId: "a1", changes: { filter: { from: "acme" } } } });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "a1", changes: { account: "support" } }, isSchedule))
      .toMatchObject({ ok: true, kind: "app", operation: { action: "update", triggerId: "a1", changes: { account: "support" } } });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "a1", changes: { sameConversation: true } }, isSchedule))
      .toMatchObject({ ok: true, kind: "app", operation: { changes: { sameConversation: true } } });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "w1", changes: { sameConversation: false } }, isSchedule))
      .toMatchObject({ ok: true, kind: "webhook", operation: { webhookId: "w1", changes: { sameConversation: false } } });
  });

  it("refuses a field the trigger's kind does not have, and unknown shapes", () => {
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "w1", changes: { schedule: {} } }, isSchedule))
      .toMatchObject({ ok: false, error: expect.stringContaining("has no schedule") });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "r1", changes: { eventTypes: ["push"] } }, isSchedule))
      .toMatchObject({ ok: false });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "a1", changes: { event: "SLACK_X" } }, isSchedule))
      .toMatchObject({ ok: false, error: expect.stringContaining("delete it and create a new one") });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "r1", changes: { account: "support" } }, isSchedule))
      .toMatchObject({ ok: false, error: expect.stringContaining("apply only to app-event triggers") });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "w1", changes: { account: "support" } }, isSchedule))
      .toMatchObject({ ok: false, error: expect.stringContaining("has no account") });
    expect(parseTriggerRequest({ ...source, action: "update", triggerId: "r1", changes: { sameConversation: true } }, isSchedule))
      .toMatchObject({ ok: true, kind: "schedule", proposal: { action: "update", routineId: "r1", changes: { sameConversation: true } } });
    expect(parseTriggerRequest({ ...source, action: "create", kind: "email", routine: {} }, isSchedule)).toMatchObject({ ok: false });
    expect(parseTriggerRequest({ ...source, action: "create", kind: "schedule", routine: {}, extra: 1 }, isSchedule)).toMatchObject({ ok: false });
  });
});

describe("triggerTarget", () => {
  const bots = {
    a: { id: "bot-a", name: "A", section: "Ops" },
    b: { id: "bot-b", name: "B", section: "Ops" },
    c: { id: "bot-c", name: "C", section: "Sales" },
  };
  const lookup = (id: string) => Object.values(bots).find((bot) => bot.id === id);
  it("needs no target for the sender, names a teammate, and refuses one outside the section", () => {
    expect(triggerTarget(bots.a, undefined, lookup)).toEqual({});
    expect(triggerTarget(bots.a, "bot-a", lookup)).toEqual({});
    expect(triggerTarget(bots.a, "bot-b", lookup)).toEqual({ forBot: { botId: "bot-b", name: "B" } });
    expect(triggerTarget(bots.a, "bot-c", lookup)).toMatchObject({ status: 403 });
    expect(triggerTarget(bots.a, "bot-zzz", lookup)).toMatchObject({ status: 404 });
    expect(triggerTarget(bots.a, "  ", lookup)).toMatchObject({ status: 400 });
  });
});
