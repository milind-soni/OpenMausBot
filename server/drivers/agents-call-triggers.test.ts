import { describe, expect, it } from "vitest";

import { callTool, type ToolCallContext } from "./agents-call.ts";

function context(answers: { api?: unknown; response?: { ok: boolean; status: number; body: Record<string, unknown> } } = {}) {
  const calls: Array<{ path: string; body?: unknown }> = [];
  const client = {
    api: async (path: string) => { calls.push({ path }); return answers.api ?? {}; },
    apiResponse: async (path: string, init: RequestInit) => {
      calls.push({ path, body: JSON.parse(String(init.body)) });
      return answers.response ?? { ok: true, status: 201, body: { resultId: "t-1", summary: "When an email arrives in Gmail from acme.com, Scout follows: Draft." } };
    },
  };
  return { calls, context: { botId: "scout", threadId: "thread-1", externalRuntime: false, sharedComputers: false, client } as unknown as ToolCallContext };
}

describe("app events in the trigger tools", () => {
  it("sends an app_event with its filter in stored words, and says it applied", async () => {
    const { calls, context: ctx } = context();
    const result = await callTool("create_trigger", {
      when: "app_event", name: "Acme", instructions: "Draft.", app: "Gmail", event: "GMAIL_NEW_GMAIL_MESSAGE",
      filter: { from: "acme.com", subject_contains: "order", label: "" }, event_config: { interval: 15 },
    }, ctx);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("Created the app-event trigger “Acme” (trigger id t-1). It applied at once");
    expect(calls[0]).toEqual({ path: "/api/internal/trigger-requests", body: {
      fromBotId: "scout", fromThreadId: "thread-1", action: "create", kind: "app",
      trigger: { name: "Acme", instructions: "Draft.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", filter: { from: "acme.com", subject: "order" }, config: { interval: 15 } },
    } });
  });

  it("refuses fields of the other kinds and a missing app or event, before anything is sent", async () => {
    const { calls, context: ctx } = context();
    expect((await callTool("create_trigger", { when: "app_event", name: "A", instructions: "B", app: "gmail", event: "X", schedule: { type: "daily", time: "09:00" } }, ctx)).text)
      .toContain("takes no schedule");
    expect((await callTool("create_trigger", { when: "app_event", name: "A", instructions: "B", app: "gmail" }, ctx)).text).toContain("Call trigger_info action=events first");
    expect((await callTool("create_trigger", { when: "schedule", name: "A", instructions: "B", app: "gmail", schedule: { type: "daily", time: "09:00" } }, ctx)).text)
      .toBe("app applies only to when=app_event.");
    expect((await callTool("create_trigger", { when: "app_event", name: "A", instructions: "B", app: "gmail", event: "X", filter: { cc: "x" } }, ctx)).text)
      .toContain("filter takes from, subject_contains, label and contains");
    expect(calls).toEqual([]);
  });

  it("lists events and names apps to connect, or says why there are none", async () => {
    const listed = await callTool("list_trigger_events", { app: "Gmail" }, context({ api: {
      apps: [{ app: "gmail", name: "Gmail", accounts: [], events: [{ event: "GMAIL_NEW_GMAIL_MESSAGE", delivery: "poll" }] }],
      notConnected: [{ app: "slack", name: "Slack" }],
    } }).context);
    expect(listed.text).toContain("GMAIL_NEW_GMAIL_MESSAGE");
    expect(listed.text).toContain("Not connected yet: Slack.");
    const none = context({ api: { apps: [], notConnected: [], unavailable: "App events need OpenMausBot's connected apps." } });
    expect((await callTool("list_trigger_events", {}, none.context)).text).toBe("App events need OpenMausBot's connected apps.");
    expect(none.calls[0]!.path).toBe("/api/internal/trigger-events?fromBotId=scout&fromThreadId=thread-1");
  });

  it("updates an app event's filter and settings through manage_trigger", async () => {
    const { calls, context: ctx } = context();
    await callTool("manage_trigger", { trigger_id: "t-1", action: "update", changes: { filter: { contains: "urgent" }, event_config: { channel_id: "C1" } } }, ctx);
    expect(calls[0]!.body).toMatchObject({ action: "update", triggerId: "t-1", changes: { filter: { text: "urgent" }, config: { channel_id: "C1" } } });
  });
});

describe("an automation on new email that a watch does better", () => {
  const CREATE = { action: "create", when: "app_event", name: "Track new email", instructions: "Tell me what came in.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" };

  it("passes the server's words on as they are, not as a failure", async () => {
    const text = "Nothing was set up. To tell the person, use watch_app.";
    const { context: ctx } = context({ response: { ok: true, status: 200, body: { state: "unchanged", text } } });
    expect(await callTool("trigger", CREATE, ctx)).toEqual({ text });
  });

  it("sends watch_app_cannot on a create or a change only when it is said", async () => {
    const body = async (args: Record<string, unknown>) => { const { calls, context: ctx } = context(); await callTool("trigger", args, ctx); return calls[0]!.body as Record<string, unknown>; };
    expect(await body({ ...CREATE, watch_app_cannot: true })).toMatchObject({ kind: "app", watchAppCannot: true, trigger: expect.not.objectContaining({ watchAppCannot: true }) });
    expect(await body({ action: "update", trigger_id: "t-1", instructions: "Label it.", watch_app_cannot: true })).toMatchObject({ watchAppCannot: true, changes: { instructions: "Label it." } });
    for (const args of [CREATE, { ...CREATE, watch_app_cannot: false }]) expect(await body(args)).not.toHaveProperty("watchAppCannot");
  });
});

describe("a schedule's confirmation, in the person's words", () => {
  // tomorrow at 9:00 in India, from today's date there
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(Date.now());
  const nextRunAt = Date.parse(`${today}T03:30:00Z`) + 86_400_000;
  const applied = (action: string) => context({ response: { ok: true, status: 201, body: {
    result: { resultId: "r-1" }, nextRunAt, timeZone: "Asia/Calcutta",
    summary: `${action === "create" ? "Create routine" : "Update routine"} “AI news” · weekdays at 9:00 India time · Bot’s current model, where it usually works · no run limit`,
  } } });
  const schedule = { type: "weekly", time: "09:00", weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"] };

  it("asks for what was assumed, with the time zone as people say it and the first run in words", async () => {
    const result = await callTool("create_trigger", { when: "schedule", name: "AI news", instructions: "Send five bullets of AI news.", schedule }, applied("create").context);
    expect(result.isError).toBeUndefined();
    expect(result.text).not.toContain("Asia/Calcutta");
    expect(result.text).toMatch(/tell the person what you set up and what you assumed: when it runs, saying the time zone as "India time", never as a zone id; where its results will appear \(here in this chat\); what each run covers; and that the first run is tomorrow \(\w+, \w+ \d+\) at 9:00 AM India time\.$/);
  });

  it("says what changed and the next run for an update, and one sentence for the rest", async () => {
    const update = await callTool("manage_trigger", { trigger_id: "r-1", action: "update", changes: { schedule } }, applied("update").context);
    expect(update.text).toMatch(/Tell the person in one plain sentence what changed, saying the time zone as "India time", and that the next run is tomorrow/);
    const paused = await callTool("manage_trigger", { trigger_id: "r-1", action: "pause" }, context({ response: { ok: true, status: 201, body: { result: { resultId: "r-1" }, nextRunAt: null, timeZone: "Asia/Calcutta" } } }).context);
    expect(paused.text).toMatch(/Tell the person in one sentence what will happen\.$/);
  });
});

describe("the trigger tool's actions", () => {
  it("updates with the fields to change at the top level, and refuses what an action cannot take, before anything is sent", async () => {
    const { calls, context: ctx } = context();
    await callTool("trigger", { action: "update", trigger_id: "t-1", name: "Inbox", run_on: null, filter: { contains: "urgent" } }, ctx);
    expect(calls[0]!.body).toEqual({ fromBotId: "scout", fromThreadId: "thread-1", action: "update", triggerId: "t-1", changes: { name: "Inbox", filter: { text: "urgent" } } });
    await callTool("trigger", { action: "update", trigger_id: "t-1", account: " support " }, ctx);
    expect(calls[1]!.body).toMatchObject({ action: "update", triggerId: "t-1", changes: { account: "support" } });
    const refused = context();
    const text = async (args: Record<string, unknown>) => (await callTool("trigger", args, refused.context)).text;
    expect(await text({ action: "update", trigger_id: "t-1" })).toMatch(/^The update action needs at least one supported field to change\. trigger takes action, trigger_id, when, name, instructions, schedule, .*, for_bot_id\.$/);
    expect(await text({ action: "update", trigger_id: "t-1", when: "schedule", name: "A" })).toBe("when applies only to action=create.");
    expect(await text({ action: "pause", trigger_id: "t-1", name: "A" })).toBe("The pause action changes no fields; send them with action=update.");
    expect(await text({ action: "delete", trigger_id: "t-1" })).toBe("trigger does not delete: call delete_trigger with the trigger_id.");
    expect(await text({ action: "pause" })).toBe("trigger action=pause needs the trigger_id from trigger_info.");
    expect(await text({ action: "create", trigger_id: "t-1", when: "webhook", name: "A", instructions: "B" })).toBe("trigger_id is for a trigger that exists; leave it out to create one.");
    expect(await text({ trigger_id: "t-1" })).toContain("trigger needs action: create, or update, pause, resume or run_now");
    expect(await text({ action: "create", when: "schedule", instructions: "B" })).toContain("needs name and instructions. trigger takes action, trigger_id, when, name, instructions,");
    expect(await text({ action: "create", when: "schedule", name: "A", instructions: "B", cron: "0 9 * * *" })).toMatch(/^A schedule trigger needs schedule\. Supported schedules: .*L for the last day/);
    const deletes = async (args: Record<string, unknown>) => (await callTool("delete_trigger", args, refused.context)).text;
    expect(await deletes({})).toBe("delete_trigger needs the trigger_id from trigger_info.");
    expect(await deletes({ trigger_id: "t-1", schedule: { type: "daily", time: "09:00" } })).toBe("delete_trigger takes only trigger_id and for_bot_id.");
    expect((await callTool("trigger_info", { action: "delete" }, refused.context)).text).toBe("trigger_info action is list, events or script.");
    expect(refused.calls).toEqual([]);
  });

  it("lists triggers or events by action", async () => {
    const listed = context({ api: { now: "2026-10-29T09:00:00Z", timeZone: "UTC", triggers: [] } });
    expect((await callTool("trigger_info", { action: "list", for_bot_id: "helper" }, listed.context)).text).toContain("This bot has no triggers.");
    expect(listed.calls[0]!.path).toBe("/api/internal/triggers?fromBotId=scout&fromThreadId=thread-1&forBotId=helper");
    const events = context({ api: { apps: [], notConnected: [] } });
    await callTool("trigger_info", { action: "events", app: "Gmail" }, events.context);
    expect(events.calls[0]!.path).toBe("/api/internal/trigger-events?fromBotId=scout&fromThreadId=thread-1&app=gmail");
  });

  it("answers a trigger id that is not this bot's, and keeps a real failure a failure", async () => {
    const missing = context({ api: { now: "2026-10-29T09:00:00Z", timeZone: "UTC",
      error: "No trigger with that id belongs to this bot. Call trigger_info without trigger_id to see its ids.", missing: true } });
    const answer = await callTool("trigger_info", { action: "list", trigger_id: "old-1" }, missing.context);
    expect(answer.isError).toBeUndefined();
    expect(answer.text).toContain("No trigger with that id belongs to this bot");
    const refused = context({ api: { now: "2026-10-29T09:00:00Z", timeZone: "UTC",
      error: "that bot's automations are set up by bots in its own department or by its Chief, or it is unavailable." } });
    expect((await callTool("trigger_info", { action: "list", for_bot_id: "helper" }, refused.context)).isError).toBe(true);
  });
});

describe("delete_trigger", () => {
  it("deletes one trigger, its own or another bot's in the section, and nothing else", async () => {
    const { calls, context: ctx } = context();
    const result = await callTool("delete_trigger", { trigger_id: " t-1 ", for_bot_id: "helper" }, ctx);
    expect(result.text).toContain("Applied delete to trigger t-1 (trigger id t-1). It applied at once");
    expect(calls).toEqual([{ path: "/api/internal/trigger-requests", body: { fromBotId: "scout", fromThreadId: "thread-1", action: "delete", triggerId: "t-1", forBotId: "helper" } }]);
  });
});

describe("same_conversation in the trigger tool", () => {
  it("sends it for an app event, webhook, schedule or update, and refuses it for a limit reset before anything is sent", async () => {
    const { calls, context: ctx } = context();
    await callTool("trigger", { action: "create", when: "app_event", name: "Acme", instructions: "Draft.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", same_conversation: true }, ctx);
    expect(calls[0]!.body).toMatchObject({ action: "create", kind: "app", trigger: { sameConversation: true } });
    await callTool("trigger", { action: "update", trigger_id: "t-1", same_conversation: false }, ctx);
    expect(calls[1]!.body).toMatchObject({ action: "update", triggerId: "t-1", changes: { sameConversation: false } });
    await callTool("trigger", { action: "create", when: "schedule", name: "A", instructions: "B", schedule: { type: "daily", time: "09:00" }, same_conversation: true }, ctx);
    expect(calls[2]!.body).toMatchObject({ action: "create", kind: "schedule", routine: { sameConversation: true } });
    const refused = context();
    const text = async (args: Record<string, unknown>) => (await callTool("trigger", args, refused.context)).text;
    expect(await text({ action: "create", when: "limit_reset", name: "A", instructions: "B", same_conversation: true }))
      .toBe("same_conversation applies only to when=app_event, when=webhook or when=schedule.");
    expect(await text({ action: "create", when: "app_event", name: "A", instructions: "B", app: "gmail", event: "X", same_conversation: "yes" }))
      .toBe("same_conversation must be true or false.");
    expect(refused.calls).toEqual([]);
  });
});

describe("a schedule's script in the trigger tool", () => {
  const schedule = { type: "interval", every_minutes: 5 };
  it("sends the script with its args, and tells the bot it waits for the person's approval", async () => {
    const { calls, context: ctx } = context({ response: { ok: true, status: 201, body: { state: "pending", requestId: "r-1", detail: "Script code:\nreturn;" } } });
    const result = await callTool("trigger", { action: "create", when: "schedule", name: "Watch CI", instructions: "Find what broke.", schedule, script: "return;", script_args: { repo: "web" } }, ctx);
    expect(calls[0]!.body).toMatchObject({ action: "create", kind: "schedule", routine: { name: "Watch CI", script: { code: "return;", args: { repo: "web" } } } });
    expect(result.text).toContain("Nothing runs yet");
    expect(result.text).toContain("Script code:");
    expect(result.text).not.toContain("It applied at once");
  });

  it("removes a script with clear_script, and refuses a script where it cannot go", async () => {
    const { calls, context: ctx } = context();
    await callTool("trigger", { action: "update", trigger_id: "t-1", clear_script: true }, ctx);
    expect(calls[0]!.body).toMatchObject({ action: "update", triggerId: "t-1", changes: { script: null } });
    expect((await callTool("trigger", { action: "create", when: "webhook", name: "A", instructions: "B", script: "return;" }, ctx)).text).toContain("takes no script");
    await callTool("trigger", { action: "update", trigger_id: "t-1", script_args: { a: 1 } }, ctx);
    expect(calls[1]!.body, "args alone keep the saved code").toMatchObject({ action: "update", triggerId: "t-1", changes: { script: { args: { a: 1 } } } });
    expect((await callTool("trigger", { action: "update", trigger_id: "t-1", script: "return;", clear_script: true }, ctx)).text).toContain("not both");
    expect(calls).toHaveLength(2);
  });

  it("gives the script API from trigger_info", async () => {
    const { calls, context: ctx } = context();
    const api = (await callTool("trigger_info", { action: "script" }, ctx)).text;
    expect(api).toContain("tools.app(app, tool, args, account?, { timeoutMs }?)");
    expect(api).toContain("{ send: { prompt } }");
    expect(calls).toEqual([]);
  });
});

it("authors an event-only code automation and delivers events through the scoped agent tool", async () => {
  const { calls, context: ctx } = context();
  const result = await callTool("create_trigger", { when: "schedule", name: "Build event", instructions: "Report failures only.", schedule: { type: "event" }, script: "return { state: event };" }, ctx);
  expect(result.isError).toBeUndefined();
  expect(calls[0]?.body).toMatchObject({ routine: { schedule: { type: "event" }, script: { code: "return { state: event };" } } });
  await callTool("automation_event", { automation_id: "routine", id: "delivery-1", type: "build.completed", data: { ok: true } }, ctx);
  expect(calls.at(-1)).toMatchObject({ path: "/api/internal/automations/events", body: { id: "delivery-1", automation_id: "routine" } });
});

it.each(["webhook", "app_event"])("passes an approved automation id on %s creation", async when => {
  const { calls, context: ctx } = context();
  const id = "029020d1-6604-4204-9d84-805de32d0394";
  const action = { when, name: "Build", instructions: "Record", automation_id: id, ...(when === "app_event" ? { app: "gmail", event: "MAIL" } : {}) };
  const result = await callTool("create_trigger", action, ctx);
  expect(result.isError).toBeUndefined();
  expect(calls[0]?.body).toMatchObject({ [when === "webhook" ? "webhook" : "trigger"]: { automationId: id } });
});

describe("scheduled trigger membership", () => {
  it("sends ordered members separately from the routine and allows member-only edits", async () => {
    const { calls, context: ctx } = context();
    const bot_ids = ["scout", "peer"];
    await callTool("trigger", { action: "create", when: "schedule", bot_ids, name: "A", instructions: "B", schedule: { type: "daily", time: "09:00" } }, ctx);
    expect(calls[0]?.body).toMatchObject({ action: "create", kind: "schedule", botIds: bot_ids });
    await callTool("trigger", { action: "update", trigger_id: "r", bot_ids }, ctx);
    expect(calls[1]?.body).toMatchObject({ action: "update", triggerId: "r", changes: {}, botIds: bot_ids });
  });

  it("rejects member lists on other actions and non-schedule creation", async () => {
    const { calls, context: ctx } = context();
    for (const args of [
      { action: "pause", trigger_id: "r" },
      { action: "create", when: "limit_reset", name: "A", instructions: "B" },
      { action: "create", when: "webhook", name: "A", instructions: "B" },
    ]) {
      expect((await callTool("trigger", { ...args, bot_ids: ["scout", "peer"] }, ctx)).isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
});
