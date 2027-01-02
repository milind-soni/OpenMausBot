import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group } from "@/state/store";
import type { Routine, RoutineRun } from "@/lib/routines";

// Hook-by-call-order harness: the page's own state survives between captures, so a click then a fresh capture shows
// what renders next. Effects never run.
const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return {
    advanced: false,
    values: [] as unknown[],
    index: 0,
    state: undefined as AppState | undefined,
    dispatch: vi.fn(),
    api: vi.fn(() => new Promise(() => {})),
  };
});
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = typeof initial === "function" ? initial() : initial;
    return [fixture.values[index], (next: unknown) => {
      fixture.values[index] = typeof next === "function" ? next(fixture.values[index]) : next;
    }];
  },
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: fixture.api, useStore: () => ({ state: fixture.state ?? original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { host: {}, dictation: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { initialState } = await import("@/state/store");
const { EventDetails, EventEditor, RoutineEditor, QuickComposer } = await import("./RoutineCalendarPage");
const { RoomMessageSchedule } = await import("./RoomMessageSchedule");
const { RoutineMisfireField } = await import("./routines/RoutineMisfireField");
const { TriggersPage: RoutinesPage } = await import("./TriggersPage");
const { scheduleLabel } = await import("@/lib/schedule-label");

afterAll(() => vi.unstubAllGlobals());

const bot: Bot = {
  id: "runner", threadId: "runner-main", name: "Runner", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "test" },
  tasks: [{ threadId: "brief-thread", title: "Morning briefs", createdAt: 1 }],
};
const other = { ...bot, id: "other", name: "Other", threadId: "other-main" };
const room: Group = {
  id: "room", threadId: "room-main", name: "Launch", memberIds: [bot.id, other.id], messages: [],
  defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1,
};
const routine: Routine = {
  id: "brief", name: "Morning brief", prompt: "Summarise my inbox and calendar.", target: "bot", botId: bot.id,
  runOn: "maus", enabled: true, schedule: { type: "daily", time: "06:30", weekdays: [0, 1, 2, 3, 4, 5, 6] },
  durationMinutes: 30, nextRunAt: Date.now() + 3_600_000, createdAt: 0, updatedAt: 0, resultsThreadId: "brief-thread",
};
const cronRoutine: Routine = {
  ...routine, id: "cron", name: "Office hours check", schedule: { type: "cron", expression: "*/20 9-17 * * 1-5", timeZone: "UTC" },
};
const runAt = (day: number, status: RoutineRun["status"]): RoutineRun => ({
  id: `run-${day}`, routineId: routine.id, routineName: routine.name, target: "bot", botId: bot.id, runOn: "maus",
  scheduledFor: day * 86_400_000, createdAt: day * 86_400_000, startedAt: day * 86_400_000,
  finishedAt: day * 86_400_000 + 95_000, status, manual: false,
});
const runs = [runAt(1, "completed"), { ...runAt(2, "failed"), seenAt: 1 }, runAt(3, "completed"), runAt(4, "completed")];

type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function nodes(value: ReactNode): Node[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const node = child as Node;
    return [node, ...nodes(node.props.children)];
  });
}
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return Children.toArray(node).map((child) => isValidElement<{ children?: ReactNode }>(child) ? textOf(child.props.children) : textOf(child)).join("");
}
const named = (name: string) => (node: Node) => typeof node.type === "function" && node.type.name === name;

function capture(render: () => ReactNode): Node[] {
  let tree: Node[] = [];
  function Capture() { fixture.index = 0; tree = nodes(render()); return null; }
  renderToStaticMarkup(createElement(Capture));
  return tree;
}
const page = () => capture(() => RoutinesPage({ onBack: vi.fn(), onOpenRoom: vi.fn() }));
function buttons(tree: Node[]): Map<string, Node["props"]> {
  const map = new Map<string, Node["props"]>();
  for (const node of tree) {
    if (node.type !== "button") continue;
    const props = node.props as { "aria-label"?: string; title?: string; children?: ReactNode };
    map.set(props["aria-label"] ?? props.title ?? textOf(props.children), node.props);
  }
  return map;
}
function markup(element: ReactElement): string {
  fixture.values = [];
  fixture.index = 0;
  return renderToStaticMarkup(element);
}
const click = (props: Node["props"] | undefined) => (props!.onClick as () => void)();

function details(item: Parameters<typeof EventDetails>[0]["item"]) {
  const props = { item, bots: [bot], onClose: vi.fn(), onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn(), onOpenRun: vi.fn() };
  return { props, tree: capture(() => EventDetails(props)), html: markup(createElement(EventDetails, props)) };
}
const routineItem = (definition: Routine, run: RoutineRun | null = null) =>
  ({ kind: "routine" as const, id: `next-${definition.id}`, at: definition.nextRunAt ?? 0, durationMinutes: 30, routine: definition, run });

beforeEach(() => {
  fixture.advanced = false;
  fixture.values = [];
  fixture.index = 0;
  fixture.dispatch.mockClear();
  fixture.api.mockClear();
  fixture.state = { ...initialState, bots: [bot], routines: [routine], routineRuns: runs };
});

describe("Automations page", () => {
  const failing: RoutineRun = { ...runAt(5, "failed"), id: "fail-1", routineId: "inbox", routineName: "Inbox check", error: "Claude is signed out" };
  const inbox: Routine = { ...routine, id: "inbox", name: "Inbox check", prompt: "Check the inbox for urgent mail.", nextRunAt: Date.now() + 7_200_000 };

  it("shows the title, List · Calendar, and New, and nothing else above the list", () => {
    const tree = page();
    const header = buttons(tree);
    expect(tree.some((node) => node.type === "h1" && textOf(node.props.children) === "Automations")).toBe(true);
    for (const label of ["List", "Calendar", "New"]) expect(header.has(label), label).toBe(true);
    for (const gone of ["Day", "Week", "History", "Run logs", "All", "Schedules", "Webhooks"]) expect(header.has(gone), gone).toBe(false);
    expect(header.get("List")!["aria-pressed"]).toBe(true);
  });

  it("lists each automation as one sentence with a plain status line and a switch", () => {
    const html = markup(createElement(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() }));
    expect(html).toContain("Every day at 6:30 AM, Runner summarises my inbox and calendar".replace("my inbox", "your inbox"));
    expect(html).toMatch(/data-automation-chip=""[^>]*>On<\/span>/);
    expect(html).toMatch(/>Last ran [^<]+ · next: [^<]+/);
    expect(html).not.toMatch(/Latest: |Not run yet|runs OK this week|Run logs/);
  });

  it("puts Needs you first, with its plain reason and the one button that fixes it", () => {
    fixture.state = { ...fixture.state!, routines: [routine, inbox], routineRuns: [...runs, failing] };
    const html = markup(createElement(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() }));
    expect(html.indexOf('data-automation-status="needs-you"')).toBeGreaterThan(-1);
    expect(html.indexOf('data-automation-status="needs-you"')).toBeLessThan(html.indexOf('data-automation-status="working"'));
    expect(html).toContain("It&#x27;s signed out. Sign in again so it can run.");
    expect(html).toContain("Sign in</button>");
  });

  it("opens one simple panel from its name", () => {
    click(buttons(page()).get("Morning brief"));
    expect(page().find(named("AutomationPanel"))!.props.automation).toMatchObject({ id: routine.id, kind: "schedule" });
  });

  it("switches to the calendar, where an event opens the same panel", () => {
    click(buttons(page()).get("Calendar"));
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "showRoutines", view: "calendar", botId: undefined });
    fixture.state = { ...fixture.state!, routinesFocus: { view: "calendar", nonce: 1 } };
    let tree = page();
    const calendar = tree.find(named("AutomationsCalendar"))!;
    expect(calendar).toBeDefined();
    (calendar.props.onOpenAutomation as (id: string) => void)(routine.id);
    tree = page();
    expect(tree.find(named("AutomationPanel"))!.props.automation).toMatchObject({ id: routine.id });
  });

  it("opens the New box, and shows the bot filter only for a long list shared by several bots", () => {
    click(buttons(page()).get("New"));
    expect(page().find(named("NewAutomation"))!.props.initialText).toBe("");
    expect(page().some((node) => node.props["aria-label"] === "All bots")).toBe(false);
    const many = Array.from({ length: 9 }, (_, index) => ({ ...routine, id: `r${index}`, botId: index % 2 ? bot.id : "other" }));
    fixture.state = { ...fixture.state!, routines: many, bots: [bot, { ...bot, id: "other", name: "Other" }] };
    expect(page().some((node) => node.props["aria-label"] === "All bots")).toBe(true);
  });

  it("starts Set it up yourself with the bot the New box would have asked, else the only bot, so Save is not dead", () => {
    click(buttons(page()).get("New"));
    (page().find(named("NewAutomation"))!.props.onSetUpYourself as (kind: string, botId: string) => void)("schedule", bot.id);
    const editor = page().find(named("RoutineEditor"))!;
    expect(editor.props.initialBotId).toBe(bot.id);
    const chosen = (props: Record<string, unknown>) => (RoutineEditor(props as never) as ReactElement<{ seed: { botIds: string[] } }>).props.seed.botIds;
    const other = { ...bot, id: "other", name: "Other" };
    expect(chosen(editor.props)).toEqual([bot.id]);
    expect(chosen({ ...editor.props, initialBotId: "other", bots: [bot, other] })).toEqual(["other"]);
    expect(chosen({ ...editor.props, initialBotId: undefined })).toEqual([bot.id]);
    expect(chosen({ ...editor.props, initialBotId: undefined, bots: [bot, other] })).toEqual([]);
  });

  it("starts the webhook editor with the bot the New box would have asked too", async () => {
    const { WebhookEditor } = await import("./WebhookTrigger");
    click(buttons(page()).get("New"));
    (page().find(named("NewAutomation"))!.props.onSetUpYourself as (kind: string, botId: string) => void)("webhook", bot.id);
    expect(page().find(named("WebhookEditor"))!.props.initialBotId).toBe(bot.id);
    const other = { ...bot, id: "other", name: "Other" };
    fixture.values = [];
    const tree = capture(() => WebhookEditor({ bots: [bot, other], initialBotId: "other", onClose: vi.fn(), onCredential: vi.fn() }));
    const picked = tree.filter((node) => node.type === "button" && String(node.props.className).includes("border-accent/70")).map((node) => textOf(node.props.children));
    expect(picked).toContain("Other");
    expect(picked).not.toContain(bot.name);
  });

  it("dims the page behind the webhook editor without blurring it", async () => {
    const { WebhookEditor } = await import("./WebhookTrigger");
    fixture.values = [];
    const tree = capture(() => WebhookEditor({ bots: [bot], onClose: vi.fn(), onCredential: vi.fn() }));
    const overlay = tree.find((node) => String(node.props.className ?? "").includes("fixed inset-0"))!;
    expect(overlay.props.className).toContain("bg-black/60");
    expect(overlay.props.className).not.toMatch(/backdrop-blur|backdrop-filter/);
  });

  it("greets an empty list, and its example fills the New box", () => {
    fixture.state = { ...fixture.state!, hydrated: true, routines: [], webhooks: [], routineRuns: [], routinesLoadState: "ready" };
    const html = markup(createElement(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() }));
    expect(html).toContain("Your bots can do things on their own.");
    expect(html).toContain("Try: every morning, summarize my inbox");
    expect(html.match(/>New<\/button>/g), "the empty list's own New is the only one").toHaveLength(1);
    click(buttons(page()).get("Try: every morning, summarize my inbox"));
    expect(page().find(named("NewAutomation"))!.props.initialText).toBe("every morning, summarize my inbox");
  });
});

describe("routine drawer", () => {
  it("shows bot, plain schedule, instructions, where it runs, results and the last four runs", () => {
    const { html } = details(routineItem(routine));
    for (const text of ["Bot", "Runner", "Schedule", scheduleLabel(routine.schedule), "What to do", routine.prompt,
      "Runs on", "This computer", "Post results to", "Morning briefs", "Run logs", "Active"]) {
      expect(html, text).toContain(text);
    }
    expect(html.match(/aria-label="Open Morning brief run:/g)).toHaveLength(4);
    expect(html).toContain("2 min");
  });

  it("opens a recent run in place", () => {
    const { props, tree } = details(routineItem(routine));
    const rows = tree.filter(named("RecentRunRow"));
    expect(rows.map((row) => (row.props.run as RoutineRun).id)).toEqual(["run-4", "run-3", "run-2", "run-1"]);
    (rows[0]!.props.onOpen as () => void)();
    expect(props.onOpenRun).toHaveBeenCalledWith(runs[3]);
  });

  it("describes the Boat runner in plain words", () => {
    expect(details(routineItem({ ...routine, runOn: "cloud" })).html).toContain("Cloud desktop");
  });

  it("Run now and Pause send the same requests as before", () => {
    const { tree } = details(routineItem(routine));
    const controls = buttons(tree);
    click(controls.get("Run now"));
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "runRoutine", routineId: routine.id }));
    click(controls.get("Pause routine"));
    expect(fixture.api).toHaveBeenCalledWith(`/api/routines/${routine.id}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
  });

  it("offers Resume and a Paused pill for a paused routine", () => {
    const pausedRoutine = { ...routine, enabled: false };
    fixture.state = { ...fixture.state!, routines: [pausedRoutine] };
    const { tree, html } = details(routineItem(pausedRoutine));
    expect(html).toContain("Paused");
    click(buttons(tree).get("Resume routine"));
    expect(fixture.api).toHaveBeenCalledWith(`/api/routines/${routine.id}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
  });

  it("shows a cron routine's schedule sentence", () => {
    expect(details(routineItem(cronRoutine)).html).toContain(scheduleLabel(cronRoutine.schedule));
  });

  it("keeps Edit and the results thread", () => {
    const { props, tree } = details(routineItem(routine));
    const controls = buttons(tree);
    expect(controls.has("Open results thread")).toBe(true);
    click(controls.get("Edit"));
    expect(props.onEdit).toHaveBeenCalledOnce();
  });
});

describe("routine editor", () => {
  const editor = (routineToEdit?: Routine) => markup(createElement(EventEditor, {
    seed: { kind: "routine", at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine: routineToEdit },
    bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
  }));
  const hidden = ['<select aria-label="Repeat"', "Routine safety limit", "Runs the whole job on the bot&#x27;s cloud desktop", "Add attachment", "Post results to", "Routine type"];

  it("keeps Simple mode to the basics with everything else behind More options", () => {
    const html = editor();
    for (const text of ["New routine", 'placeholder="What should happen?"', "Who does it", "When", "Once", "Every day", "Weekdays", "Every week", "More options"]) {
      expect(html, text).toContain(text);
    }
    expect(html).toContain('aria-expanded="false"');
    for (const text of hidden) expect(html, text).not.toContain(text);
    expect(html).toMatch(/>Save<\/button>/);
    expect(html).not.toMatch(/routine<\/button>/i);
  });

  it("marks the routine's repeat choice", () => {
    expect(editor(routine)).toMatch(/aria-pressed="true"[^>]*>Every day</);
  });

  it("opens More options for a schedule the basics cannot show", () => {
    const html = editor(cronRoutine);
    expect(html).toContain('aria-expanded="true"');
    for (const text of hidden.filter((text) => text !== "Routine type")) expect(html, text).toContain(text);
    expect(html).not.toMatch(/aria-pressed="true"/);
  });

  it("shows a saved startup choice when the simple editor opens", () => {
    const html = editor({ ...routine, runOnStartup: true });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(/<input type="checkbox" aria-label="Also run when MausBot starts"[^>]*checked[^>]*>/);
  });

  it("shows a saved phone alert line when the simple editor opens, saves a changed one, and clears an emptied one", () => {
    const withLine = { ...routine, pushLine: "Morning brief is ready" };
    expect(editor(routine)).toContain('aria-expanded="false"');
    expect(editor(withLine)).toMatch(/Words for the phone alert<input[^>]*value="Morning brief is ready"/);
    expect(editor({ ...withLine, deliver: "brief" })).not.toContain("Words for the phone alert");
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine: withLine }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() };
    fixture.values = [];
    for (const [typed, sent] of [[" Brief is in ", "Brief is in"], ["  ", null]] as const) {
      const input = capture(() => EventEditor(props)).find(named("RoutinePushLineField"))!;
      (input.props.onChange as (value: string) => void)(typed);
      click(buttons(capture(() => EventEditor(props))).get("Save"));
      const [, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
      expect(JSON.parse(init.body).pushLine).toBe(sent);
      fixture.values = [];
    }
  });

  it("offers Remember the last run for a repeating routine, off unless the routine has it", () => {
    expect(editor(routine)).toMatch(/<input type="checkbox" aria-label="Remember the last run"(?![^>]*checked)[^>]*>/);
    expect(editor({ ...routine, continuity: true })).toMatch(/<input type="checkbox" aria-label="Remember the last run"[^>]*checked[^>]*>/);
    expect(editor(routine)).toContain("Each run starts with the previous run&#x27;s report");
  });

  it("schedules a goal in the bot's own chat when no group is chosen", () => {
    const ownGoal: Routine = { ...routine, id: "own-goal", name: "Ship the fix", target: "room-goal", groupId: undefined, resultsThreadId: undefined };
    const html = editor(ownGoal);
    expect(html).toContain("Where it runs");
    expect(html).toMatch(/<option value="" selected="">Just the bot, in its own chat<\/option>/);
    expect(html).toContain("The bot works on the goal in its own chat until it is done.");
    expect(html).toContain("Runner");
    expect(html).not.toContain("Create a group from the sidebar first");

    fixture.values = [];
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine: ownGoal }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() };
    click(buttons(capture(() => EventEditor(props))).get("Save"));
    const [, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
    expect(JSON.parse(init.body)).toMatchObject({ target: "room-goal", botId: bot.id, groupId: null });
  });

  it("prefills and saves a scheduled room message without a one-on-one destination", async () => {
    fixture.state = { ...fixture.state!, bots: [bot, other], groups: [room] };
    const saved = { ...routine, target: "room-message" as const, groupId: room.id, runOn: "maus" as const };
    fixture.api.mockResolvedValueOnce({ routine: saved });
    const onClose = vi.fn(), onSavedRoutine = vi.fn();
    const props = {
      bots: [bot, other], initialBotId: bot.id, initialTarget: "room-message" as const,
      initialGroupId: room.id, initialDescription: "@everyone Share today's plan", plain: true, onClose, onSavedRoutine,
    };
    const editorProps = () => (RoutineEditor(props) as ReactElement<Parameters<typeof EventEditor>[0]>).props;
    let tree = capture(() => EventEditor(editorProps()));
    const title = tree.find((node) => node.props["aria-label"] === "Title")!;
    (title.props.onChange as (event: unknown) => void)({ target: { value: "Daily standup" } });
    tree = capture(() => EventEditor(editorProps()));
    const destination = tree.find((node) => node.props.id === "routine-goal-room")!;
    expect(textOf(destination.props.children)).toBe("Launch");
    expect(textOf(destination.props.children)).not.toContain("Just the bot");
    expect(tree.some((node) => textOf(node.props.children).includes("responder settings"))).toBe(true);
    click(buttons(tree).get("Schedule message"));
    await vi.waitFor(() => expect(onSavedRoutine).toHaveBeenCalledWith(saved));
    const [path, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect([path, init.method]).toEqual(["/api/routines", "POST"]);
    expect(JSON.parse(init.body)).toMatchObject({
      name: "Daily standup", target: "room-message", groupId: room.id, botId: bot.id,
      runOn: "maus", prompt: "@everyone Share today's plan", attachments: [], continuity: false,
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("saves the composer picks with a new scheduled message, and leaves them out once its words change", async () => {
    fixture.state = { ...fixture.state!, bots: [bot, other], groups: [room] };
    fixture.api.mockResolvedValue({ routine: { ...routine, target: "room-message", groupId: room.id, runOn: "maus" } });
    const props = {
      bots: [bot, other], initialBotId: bot.id, initialTarget: "room-message" as const,
      initialGroupId: room.id, initialDescription: "@Other report", initialMentions: [other.id], plain: true, onClose: vi.fn(), onSavedRoutine: vi.fn(),
    };
    const editorProps = () => (RoutineEditor(props) as ReactElement<Parameters<typeof EventEditor>[0]>).props;
    const type = (label: string, value: string) => {
      const field = capture(() => EventEditor(editorProps())).find((node) => node.props["aria-label"] === label)!;
      (field.props.onChange as (event: unknown) => void)({ target: { value } });
    };
    const save = async () => {
      click(buttons(capture(() => EventEditor(editorProps()))).get("Schedule message"));
      await vi.waitFor(() => expect(fixture.api).toHaveBeenCalled());
      const [, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
      fixture.api.mockClear();
      return JSON.parse(init.body);
    };
    type("Title", "Daily standup");
    expect((await save()).mentions).toEqual([other.id]);
    type("Description", "@Other and @Runner report");
    expect(await save()).not.toHaveProperty("mentions");
  });

  it("repairs a scheduled message whose saved owner left the room", async () => {
    fixture.state = { ...fixture.state!, bots: [bot, other], groups: [room] };
    const stale: Routine = { ...routine, target: "room-message", groupId: room.id, botId: "gone", runOn: "maus" };
    fixture.api.mockResolvedValue({ routine: stale });
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [stale.botId], routine: stale }, bots: [bot, other], onClose: vi.fn(), onSavedCall: vi.fn() };
    const save = buttons(capture(() => EventEditor(props))).get("Save")!;
    expect(save.disabled).toBeFalsy();
    click(save);
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalled());
    const [path, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect([path, init.method, JSON.parse(init.body).botId]).toEqual([`/api/routines/${stale.id}`, "PATCH", bot.id]);
  });

  it("clears a several-bot roster when a routine becomes a room message", async () => {
    fixture.state = { ...fixture.state!, bots: [bot, other], groups: [room] };
    const several: Routine = { ...routine, botIds: [bot.id, other.id] };
    fixture.api.mockResolvedValue({ routine: several });
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id, other.id], routine: several }, bots: [bot, other], onClose: vi.fn(), onSavedCall: vi.fn() };
    let tree = capture(() => EventEditor(props));
    click(buttons(tree).get("More options"));
    tree = capture(() => EventEditor(props));
    click(tree.find((node) => node.type === "button" && typeof node.props["aria-pressed"] === "boolean" && textOf(node.props.children).startsWith("Room message"))!.props);
    tree = capture(() => EventEditor(props));
    click(buttons(tree).get("Save"));
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalled());
    const [, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect(JSON.parse(init.body)).toMatchObject({ target: "room-message", groupId: room.id, botId: bot.id, botIds: [] });
  });

  it("keeps the /schedule draft on cancel and clears it through the save callback", () => {
    const onClose = vi.fn(), onSaved = vi.fn();
    const element = RoomMessageSchedule({ group: room, members: [bot, other], bots: [bot, other], description: "@everyone Share today's plan", onClose, onSaved });
    expect(element.props).toMatchObject({
      initialBotId: bot.id, initialTarget: "room-message", initialGroupId: room.id,
      initialDescription: "@everyone Share today's plan", plain: true,
    });
    element.props.onClose();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
    element.props.onSavedRoutine(routine);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("shows a routine's pause-after-firing reason with its date in the drawer and list", () => {
    const at = Date.parse("2026-12-29T09:05:00Z");
    const paused: Routine = { ...routine, enabled: false, nextRunAt: null, pauseAfterFiring: true, pausedAfterFiringAt: at };
    fixture.state = { ...fixture.state!, routines: [paused] };
    const { html } = details(routineItem(paused));
    expect(html).toContain("Paused after firing on");
    expect(html).toContain("data-routine-paused-reason");
    const pageHtml = markup(createElement(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() }));
    expect(pageHtml).toContain("Paused after firing on");
    expect(pageHtml).toContain("data-automation-paused-reason");
  });

  it("offers Pause after firing once off by default, saves the switch, and hides it for one-time routines", () => {
    const props = {
      seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine },
      bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
    };
    const withPause: Routine = { ...routine, pauseAfterFiring: true };
    expect(editor(routine)).toMatch(/<input type="checkbox" aria-label="Pause after firing once"(?![^>]*checked)[^>]*>/);
    expect(editor(withPause)).toMatch(/<input type="checkbox" aria-label="Pause after firing once"[^>]*checked[^>]*>/);
    expect(editor({ ...routine, schedule: { type: "once", at: Date.now() + 3_600_000 } })).not.toContain("Pause after firing once");
    fixture.values = [];
    const option = (tree: Node[]) => tree.find((node) => named("RoutineOptionCheckbox")(node) && node.props.label === "Pause after firing once");
    let tree = capture(() => EventEditor(props));
    expect(option(tree)).toBeDefined();
    expect(option(tree)!.props.checked).toBe(false);
    (option(tree)!.props.onChange as (checked: boolean) => void)(true);
    tree = capture(() => EventEditor(props));
    expect(option(tree)!.props.checked).toBe(true);
    click(buttons(tree).get("Save"));
    const [path, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect([path, init.method]).toEqual([`/api/routines/${routine.id}`, "PATCH"]);
    expect(JSON.parse(init.body)).toMatchObject({ pauseAfterFiring: true });
    fixture.values = [];
    const savedProps = { ...props, seed: { ...props.seed, routine: withPause } };
    tree = capture(() => EventEditor(savedProps));
    (option(tree)!.props.onChange as (checked: boolean) => void)(false);
    tree = capture(() => EventEditor(savedProps));
    click(buttons(tree).get("Save"));
    const [, off] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
    expect(JSON.parse(off.body)).toMatchObject({ pauseAfterFiring: false });
  });

  it("hides Pause after firing once for limit-reset and brief delivery routines", () => {
    expect(editor({ ...routine, schedule: { type: "limit_reset", engine: "test", repeat: "once", at: null } })).not.toContain("Pause after firing once");
    expect(editor({ ...routine, schedule: { type: "limit_reset", engine: "test", repeat: "every_reset", at: null } })).not.toContain("Pause after firing once");
    expect(editor({ ...routine, deliver: "brief" })).not.toContain("Pause after firing once");
  });

  it("hides Remember the last run for a one-time routine", () => {
    expect(editor()).not.toContain("Remember the last run");
  });

  it("saves the switch with the routine, and turning it off saves false", () => {
    const props = {
      seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine },
      bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
    };
    fixture.values = [];
    let tree = capture(() => EventEditor(props));
    const toggle = () => tree.find((node) => named("RoutineOptionCheckbox")(node) && node.props.label === "Remember the last run")!;
    (toggle().props.onChange as (checked: boolean) => void)(true);
    tree = capture(() => EventEditor(props));
    expect(toggle().props.checked).toBe(true);
    click(buttons(tree).get("Save"));
    const [path, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect(path).toBe(`/api/routines/${routine.id}`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toMatchObject({ continuity: true });

    fixture.values = [];
    const on = { ...props, seed: { ...props.seed, routine: { ...routine, continuity: true } } };
    tree = capture(() => EventEditor(on));
    (toggle().props.onChange as (checked: boolean) => void)(false);
    tree = capture(() => EventEditor(on));
    click(buttons(tree).get("Save"));
    const [, off] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
    expect(JSON.parse(off.body)).toMatchObject({ continuity: false });
  });

  it("offers Keep one conversation per routine for a repeating routine, off unless the routine has it", () => {
    expect(editor(routine)).toMatch(/<input type="checkbox" aria-label="Keep one conversation per routine"(?![^>]*checked)[^>]*>/);
    expect(editor({ ...routine, sameConversation: true })).toMatch(/<input type="checkbox" aria-label="Keep one conversation per routine"[^>]*checked[^>]*>/);
    expect(editor(routine)).toContain("Each run continues in the same thread as the previous run instead of starting a new conversation");
  });

  it("starts a new repeating routine with Keep one conversation per routine on, and without the lent computer while it is", () => {
    fixture.advanced = true;
    fixture.values = [];
    fixture.state = { ...fixture.state!, config: { box: { configured: false }, routineLending: true } as AppState["config"] };
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id] }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() };
    const tree = () => capture(() => EventEditor(props));
    const option = (label: string) => tree().find((node) => named("RoutineOptionCheckbox")(node) && node.props.label === label);
    (tree().find((node) => node.props["aria-label"] === "Repeat")!.props.onChange as (event: unknown) => void)({ target: { value: "daily" } });
    expect(option("Keep one conversation per routine")?.props.checked).toBe(true);
    expect(option("May use my lent computer")).toBeUndefined();
    click(buttons(tree()).get("Save"));
    const [path, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect([path, init.method]).toEqual(["/api/routines", "POST"]);
    expect(JSON.parse(init.body)).toMatchObject({ sameConversation: true, useLentComputer: false });

    (option("Keep one conversation per routine")!.props.onChange as (checked: boolean) => void)(false);
    expect(option("May use my lent computer")?.props.checked).toBe(false);
  });

  it.each([
    { type: "once", at: Date.now() + 3_600_000 },
    { type: "limit_reset", engine: "test", repeat: "once", at: null },
    { type: "limit_reset", engine: "test", repeat: "every_reset", at: null },
  ] as const)("omits the hidden conversation setting when editing a $type routine", (schedule) => {
    const saved: Routine = { ...routine, schedule, ...(schedule.type === "once" ? { sameConversation: true } : {}) };
    expect(editor(saved)).not.toContain("Keep one conversation per routine");
    fixture.values = [];
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine: saved }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() };
    click(buttons(capture(() => EventEditor(props))).get("Save"));
    const [, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
    expect(JSON.parse(init.body)).not.toHaveProperty("sameConversation");
  });

  it("clears the stored conversation setting when switching to a limit reset", () => {
    fixture.advanced = true;
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine: { ...routine, sameConversation: true } }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() };
    const tree = () => capture(() => EventEditor(props));
    const repeat = tree().find((node) => node.props["aria-label"] === "Repeat")!;
    (repeat.props.onChange as (event: unknown) => void)({ target: { value: "limit_reset" } });
    click(buttons(tree()).get("Save"));
    const [, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
    expect(JSON.parse(init.body)).toMatchObject({ schedule: { type: "limit_reset" }, sameConversation: false });
  });

  it("offers the lent computer only where this server can lend one, and never with one conversation per routine", () => {
    expect(editor(routine)).not.toContain("May use my lent computer");
    fixture.state = { ...fixture.state!, config: { box: { configured: false }, routineLending: true } as AppState["config"] };
    expect(editor(routine)).toMatch(/<input type="checkbox" aria-label="May use my lent computer"(?![^>]*checked)[^>]*>/);
    expect(editor({ ...routine, sameConversation: true })).not.toContain("May use my lent computer");
    fixture.state = { ...fixture.state!, config: { box: { configured: false }, routineLending: false } as AppState["config"] };
    // A routine that already has it keeps the box, so it can be turned off.
    expect(editor({ ...routine, useLentComputer: true })).toMatch(/<input type="checkbox" aria-label="May use my lent computer"[^>]*checked[^>]*>/);
  });

  it("sends the lent computer opt-in only when the box is shown", () => {
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() };
    click(buttons(capture(() => EventEditor(props))).get("Save"));
    expect(JSON.parse((fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }])[1].body)).not.toHaveProperty("useLentComputer");
    fixture.state = { ...fixture.state!, config: { box: { configured: false }, routineLending: true } as AppState["config"] };
    fixture.values = [];
    let tree = capture(() => EventEditor(props));
    const toggle = () => tree.find((node) => named("RoutineOptionCheckbox")(node) && node.props.label === "May use my lent computer")!;
    (toggle().props.onChange as (checked: boolean) => void)(true);
    tree = capture(() => EventEditor(props));
    click(buttons(tree).get("Save"));
    expect(JSON.parse((fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }])[1].body)).toMatchObject({ useLentComputer: true });
  });

  it("saves the Keep one conversation per routine switch with the routine", () => {
    const props = {
      seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine },
      bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
    };
    fixture.values = [];
    let tree = capture(() => EventEditor(props));
    const toggle = () => tree.find((node) => named("RoutineOptionCheckbox")(node) && node.props.label === "Keep one conversation per routine")!;
    (toggle().props.onChange as (checked: boolean) => void)(true);
    tree = capture(() => EventEditor(props));
    expect(toggle().props.checked).toBe(true);
    click(buttons(tree).get("Save"));
    const [path, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect(path).toBe(`/api/routines/${routine.id}`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toMatchObject({ sameConversation: true });

    fixture.values = [];
    const on = { ...props, seed: { ...props.seed, routine: { ...routine, sameConversation: true } } };
    tree = capture(() => EventEditor(on));
    (toggle().props.onChange as (checked: boolean) => void)(false);
    tree = capture(() => EventEditor(on));
    click(buttons(tree).get("Save"));
    const [, off] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
    expect(JSON.parse(off.body)).toMatchObject({ sameConversation: false });
  });

  it("turns a one-time routine that already happened back on when it is saved with a new time, and leaves any other's switch alone", async () => {
    const save = async (saved: Routine) => {
      fixture.values = [];
      const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], routine: saved }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() };
      click(buttons(capture(() => EventEditor(props))).get("Save"));
      await vi.waitFor(() => expect(fixture.api).toHaveBeenCalled());
      const [, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }];
      fixture.api.mockClear();
      return JSON.parse(init.body);
    };
    const once = { ...routine, schedule: { type: "once" as const, at: Date.now() - 3_600_000 }, nextRunAt: null };
    expect(await save({ ...once, enabled: false })).toMatchObject({ enabled: true });
    expect(await save({ ...once, enabled: false, schedule: { type: "once", at: Date.now() + 7_200_000 } })).not.toHaveProperty("enabled");
    expect(await save({ ...routine, enabled: false })).not.toHaveProperty("enabled");
  });

  it("shows a routine with no thread of its own reporting into the thread it last posted in", () => {
    fixture.advanced = true;
    const { resultsThreadId: _chosen, ...unchosen } = routine;
    const destination = (html: string) => html.slice(html.indexOf("Post results to")).match(/^[\s\S]*?<\/select>/)![0];
    expect(destination(editor(unchosen))).toContain('<option value="new" selected="">Same thread as last time</option>');
    expect(destination(editor(routine))).toContain('<option value="brief-thread" selected="">Morning briefs</option>');
  });

  it("leaves the Advanced editor as it was", () => {
    fixture.advanced = true;
    const html = editor();
    for (const text of ['placeholder="Add title"', '<select aria-label="Repeat"', "Assign a bot", "Runs the whole job on the bot&#x27;s cloud desktop", "Post results to", "Routine type", "New event"]) {
      expect(html, text).toContain(text);
    }
    expect(html).not.toContain("More options");
    expect(html).not.toContain("What should happen?");
  });
});

describe("a new routine's audience on a team's Cloud", () => {
  const quotes = { ...bot, id: "quotes", name: "Quotes", threadId: "mine", mainThreadId: "main", tasks: [
    { threadId: "main", title: "Shared chat", createdAt: 1, sharedChat: true }, { threadId: "mine", title: "Salary talk", createdAt: 2, private: true },
  ] } as Bot;
  const other = { ...bot, id: "other", name: "Other", threadId: "other-main", mainThreadId: "other-main", tasks: [{ threadId: "other-main", title: "Shared chat", createdAt: 1, sharedChat: true }] } as Bot;
  /** The form as opened with this bot's chat on screen; what it shows, and what Save sends. */
  function opened(onScreen: Bot, state: Partial<AppState> = {}) {
    fixture.state = { ...initialState, bots: [onScreen, other], selectedId: onScreen.id, activeView: "chat", config: { box: { configured: false }, team: { id: "t1", name: "Acme" } } as AppState["config"], ...state };
    fixture.values = [];
    fixture.api.mockClear();
    const props = { seed: { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [onScreen.id], name: "Salary check", description: "Check the bands" },
      bots: [onScreen, other], onClose: vi.fn(), onSavedCall: vi.fn() };
    const tree = () => capture(() => EventEditor(props));
    const line = () => tree().find(named("RoutineAudience"))!.props as { value: unknown; bot?: Bot; team?: { name: string } };
    const saved = () => {
      click(buttons(tree()).get("Save"));
      return JSON.parse((fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }])[1].body) as { resultsThreadId?: unknown };
    };
    return { props, tree, line, saved, html: () => renderToStaticMarkup(createElement(EventEditor, props)) };
  }

  it("opened from a private chat, it is private: the line says so without opening More options, and Save sends Just me", () => {
    const form = opened(quotes);
    expect(form.line()).toMatchObject({ value: "just-me", team: { name: "Acme" } });
    const html = form.html();
    expect(html).toContain('data-routine-audience="me"');
    expect(html).toContain("Private · only you");
    expect(html, "More options stays closed").not.toContain("Post results to");
    opened(quotes);
    expect(opened(quotes).saved().resultsThreadId).toBe("just-me");
  });

  it("opened from the shared chat, it is shared and says who will see it", () => {
    const form = opened({ ...quotes, threadId: "main" });
    expect(form.line().value).toBe("main");
    expect(form.html()).toContain("Shared · everyone in Acme can see");
    expect(opened({ ...quotes, threadId: "main" }).saved().resultsThreadId).toBe("main");
  });

  it("opened where no chat is on screen, or moved to another bot, it is private until the person chooses", () => {
    expect(opened({ ...quotes, threadId: "main" }, { activeView: "routines" }).saved().resultsThreadId).toBe("just-me");
    const form = opened({ ...quotes, threadId: "main" });
    const picker = form.tree().find(named("BotPicker"))!.props as { onChange: (ids: string[]) => void };
    picker.onChange(["other"]);
    expect(form.line().value, "the shared chat on screen was Quotes', not Other's").toBe("just-me");
    expect(form.saved().resultsThreadId).toBe("just-me");
  });

  it("off a team the form is as it was: no line, and the bot's own results chat", () => {
    const form = opened(quotes, { config: initialState.config });
    expect(form.line().team).toBeUndefined();
    expect(form.html()).not.toContain("data-routine-audience");
    expect(form.saved().resultsThreadId).toBeNull();
  });
});


describe("routine model selection", () => {
  const alternative = { instanceId: "test", model: "smaller", effort: "low" as const };
  const seed = { kind: "routine" as const, at: Date.now() + 3_600_000, durationMinutes: 30, botIds: [bot.id], name: "Fixture routine", description: "Summarize fixture text" };
  const picker = (tree: Node[]) => tree.find(named("RoutineModelPicker"));
  const choose = (tree: Node[], model: unknown) => (picker(tree)!.props.onChange as (value: unknown) => void)(model);
  const savedBody = () => JSON.parse((fixture.api.mock.calls.at(-1) as unknown as [string, { body: string }])[1].body);
  const eventProps = (existing?: Routine) => ({ seed: { ...seed, routine: existing }, bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn() });
  const openMore = (tree: Node[]) => click(buttons(tree).get("More options"));

  it("keeps the picker under More options in the simple editor and opens it for a saved override", () => {
    const props = eventProps(); const tree = () => capture(() => EventEditor(props));
    expect(picker(tree())).toBeUndefined();
    openMore(tree());
    expect(picker(tree())?.props.value).toBeNull();
    fixture.values = [];
    expect(picker(capture(() => EventEditor(eventProps({ ...routine, modelSelection: alternative }))))?.props.value).toEqual(alternative);
    fixture.values = [];
    fixture.advanced = true;
    expect(picker(capture(() => EventEditor(eventProps())))?.props.value).toBeNull();
  });

  it("new routines follow the bot default unless a specific model is chosen", () => {
    const props = eventProps(); const tree = () => capture(() => EventEditor(props));
    openMore(tree());
    expect(picker(tree())?.props.value).toBeNull();
    click(buttons(tree()).get("Save"));
    expect(savedBody()).not.toHaveProperty("modelSelection");
    fixture.values = [];
    openMore(tree());
    choose(tree(), alternative);
    click(buttons(tree()).get("Save"));
    expect(savedBody().modelSelection).toEqual(alternative);
  });

  it("an existing selection is preserved without being rewritten and null explicitly clears it", () => {
    const props = eventProps({ ...routine, modelSelection: alternative }); const tree = () => capture(() => EventEditor(props));
    expect(picker(tree())?.props.value).toEqual(alternative);
    click(buttons(tree()).get("Save"));
    expect(savedBody()).not.toHaveProperty("modelSelection");
    fixture.values = [];
    choose(tree(), null);
    click(buttons(tree()).get("Save"));
    expect(savedBody().modelSelection).toBeNull();
  });

  it("limits this model picker to one-bot routines, excluding limit reset and room goals", () => {
    fixture.advanced = true;
    for (const existing of [
      { ...routine, schedule: { type: "limit_reset", engine: "test", repeat: "once", at: null } },
      { ...routine, target: "room-goal" },
      { ...routine, botIds: [bot.id, "other"] },
    ] as Routine[]) {
      fixture.values = [];
      expect(picker(capture(() => EventEditor(eventProps(existing))))).toBeUndefined();
    }
  });

  it("preserves a multi-bot routine's existing override when editing its name, even though the picker is hidden", () => {
    const props = eventProps({ ...routine, botIds: [bot.id, "other"], modelSelection: alternative }); const tree = () => capture(() => EventEditor(props));
    expect(picker(tree())).toBeUndefined();
    const title = tree().find(node => node.type === "input" && node.props.value === routine.name)!;
    (title.props.onChange as (event: unknown) => void)({ target: { value: "Renamed routine" } });
    click(buttons(tree()).get("Save"));
    expect(savedBody().name).toBe("Renamed routine");
    expect(savedBody()).not.toHaveProperty("modelSelection");
  });

  it("clears the override only when saving a single-bot conversion to a limit reset, not when previewing and returning", () => {
    fixture.advanced = true;
    const props = eventProps({ ...routine, modelSelection: alternative }); const tree = () => capture(() => EventEditor(props));
    const repeat = () => tree().find(node => node.props["aria-label"] === "Repeat")!;
    const select = (value: string) => (repeat().props.onChange as (event: unknown) => void)({ target: { value } });
    select("limit_reset");
    expect(picker(tree())).toBeUndefined();
    select("daily");
    expect(picker(tree())?.props.value).toEqual(alternative);
    select("limit_reset");
    click(buttons(tree()).get("Save"));
    expect(savedBody()).toMatchObject({ schedule: { type: "limit_reset" }, modelSelection: null });
  });

  it("does not save a changed model that cannot run on the selected cloud desktop", () => {
    const props = eventProps({ ...routine, runOn: "cloud" }); const tree = () => capture(() => EventEditor(props));
    choose(tree(), alternative);
    click(buttons(tree()).get("Save"));
    expect(fixture.api).not.toHaveBeenCalled();
    expect(tree().some(node => textOf(node.props.children).includes("This model is not available on the selected cloud desktop"))).toBe(true);
  });

  it("leaves the model out of the quick composer, so its routines follow the bot default", () => {
    const onMore = vi.fn();
    const props = { seed, bots: [bot], onClose: vi.fn(), onMore, onSavedRoutine: vi.fn(), onSavedCall: vi.fn() };
    const tree = () => capture(() => QuickComposer(props));
    expect(picker(tree())).toBeUndefined();
    click(buttons(tree()).get("Choose repeating schedules and other options"));
    expect(onMore.mock.calls[0]![0]).not.toHaveProperty("modelSelection");
    click(buttons(tree()).get("Save"));
    expect(savedBody()).not.toHaveProperty("modelSelection");
  });
});

describe("what a routine does about what it missed while offline", () => {
  it("offers the choice in the editor and saves the one picked", async () => {
    fixture.advanced = true;
    fixture.state = { ...fixture.state!, bots: [bot], groups: [] };
    fixture.api.mockResolvedValueOnce({ routine: { ...routine, misfire: "skip" } });
    const onSavedRoutine = vi.fn();
    const props = { routine, bots: [bot], onClose: vi.fn(), onSavedRoutine };
    const editorProps = () => (RoutineEditor(props) as ReactElement<Parameters<typeof EventEditor>[0]>).props;
    const field = (tree: Node[]) => tree.find(named("RoutineMisfireField"))!;
    const drawn = (node: Node) => capture(() => RoutineMisfireField(node.props as never));

    let tree = capture(() => EventEditor(editorProps()));
    expect(field(tree), "no choice of what to do about missed runs").toBeDefined();
    let inner = drawn(field(tree));
    const choice = inner.find((node) => node.props["aria-label"] === "Missed while offline");
    expect(choice).toBeDefined();
    expect(inner.some((node) => node.props["aria-label"] === "Only if missed less than")).toBe(true);
    (field(tree).props.onMisfire as (next: "skip" | "catch_up") => void)("skip");

    tree = capture(() => EventEditor(editorProps()));
    expect(drawn(field(tree)).some((node) => node.props["aria-label"] === "Only if missed less than")).toBe(false);
    click(buttons(tree).get("Save"));
    await vi.waitFor(() => expect(onSavedRoutine).toHaveBeenCalled());
    const [path, init] = fixture.api.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
    expect([path, init.method]).toEqual([`/api/routines/${routine.id}`, "PATCH"]);
    // The reset is explicit: the server keeps a window the patch leaves out, so switching to Skip has to clear it.
    expect(JSON.parse(init.body)).toMatchObject({ misfire: "skip", catchUpMaxMinutes: null });
  });
});
