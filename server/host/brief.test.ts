import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { NeedsYouItem } from "../../shared/today.ts";
import { widgetActions, type WidgetRoot } from "../../shared/widget.ts";
import type { CalendarEvent, EmailHeader, ReadSession, ThreadMessage } from "../connected-reads.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RoutineRun } from "../routines.ts";
import { Store, type Message } from "../store.ts";
import { AWAY_MS, createBrief, type BriefDeps } from "./brief.ts";
import { briefCard } from "./brief-cards.ts";
import { ENGLISH_BRIEF } from "./brief-words.ts";

const MINUTE = 60_000;
const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const guest: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ada: EmailHeader = { id: "m1", threadId: "t1", at: 0, from: "Ada <ada@x.test>", subject: "Q3 numbers", preview: "Can you send them?" };
const standup: CalendarEvent = {
  id: "uid-1", title: "Standup", start: 0, end: 0, allDay: false, status: "confirmed", selfDeclined: false, joinUrl: "https://meet.google.com/abc",
  attendees: [{ email: "me@x.test", self: true, organizer: true }, { email: "ada@x.test", name: "Ada", self: false, organizer: false }],
};

function setup(options: { decisions?: BriefDeps["decisions"]; hosted?: boolean; needsYou?: NeedsYouItem[]; language?: string; ideas?: string[]; session?: ReadSession } = {}) {
  let watching = true;
  const dir = mkdtempSync(join(tmpdir(), "omb-brief-"));
  dirs.push(dir);
  let now = Date.parse("2026-10-22T08:00:00Z");
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const chief = store.createBot({ name: "Chief" });
  store.setChiefOfStaff(chief.id);
  const notified: string[] = [];
  const failed: Array<[string, string]> = [];
  const kept: string[] = [];
  const items = new Map<string, { mail: EmailHeader[]; prep: Array<{ key: string; event: CalendarEvent }> }>();
  const runs: RoutineRun[] = [];
  const addresses = new Map<string, string>();
  let busy = false;
  const make = () => createBrief({
    decisions: options.decisions, store, dataDir: dir, now: () => now, hosted: options.hosted ?? false, watching: () => watching, mainThread: () => store.bot(chief.id)!.threadId, threadBusy: () => busy,
    notify: (_bot, _thread, detail) => notified.push(detail), runs: () => runs, needsYou: () => options.needsYou ?? [], engineName: () => "Claude",
    hostTimeZone: () => "UTC", language: () => options.language, session: () => options.session ?? null, address: () => "me@x.test",
    addressOf: (key) => addresses.get(key), failRun: (id, why) => failed.push([id, why]), keep: (key) => kept.push(key), items: (key) => items.get(key) ?? null,
    ideas: (botId) => (botId === chief.id && options.ideas ? { ideas: options.ideas, conversations: 3 } : { ideas: [], conversations: 0 }),
  });
  let brief = make();
  const thread = () => store.bot(chief.id)!.threadId;
  const rows = (): Message[] => store.messagesFor(thread());
  const card = () => rows().findLast((message) => message.serverCard && message.widget?.root.title === "Your brief");
  const shown = () => JSON.stringify(card()?.widget?.root ?? null);
  const watchRun = (key: string, reply: string): RoutineRun => {
    const runThread = store.createTask(chief.id, "Keep an eye on my day", false)!.threadId;
    store.appendMessage(runThread, { role: "bot", kind: "text", text: reply, turnId: "turn-1" });
    return { id: `run-${key}`, routineId: "watch", routineName: "Keep an eye on my day", target: "bot", botId: chief.id, runOn: "maus", scheduledFor: now, status: "completed",
      manual: false, threadId: runThread, checkKey: key, deliver: "brief", access: "read-and-draft", createdAt: now };
  };
  return {
    get brief() { return brief; }, store, chief, notified, failed, kept, items, runs, addresses, rows, card, shown, watchRun, thread,
    advance: (ms: number) => { now += ms; }, now: () => now, busy: (value: boolean) => { busy = value; }, restart: () => { brief = make(); },
    watch: (on: boolean) => { watching = on; },
  };
}

describe("the brief", () => {
  it("links last week's accepted results without sending a new alert or including the objective", async()=>{
    const s:ReturnType<typeof setup>=setup({decisions:()=>({
      decisions:[],otherNeeds:[],linked:new Set<string>(),
      weekly:[{title:"Daily digest",accepted:4,minutes:7,review:false,botId:s.chief.id,threadId:s.thread()}],
    })});
    await s.brief.active("desktop","UTC");
    expect(s.shown()).toContain("brief.card.weekly");
    expect(s.shown()).toContain("4 accepted · 7 min checking");
    expect(s.shown()).toContain("open_thread");
    expect(s.notified).toEqual([]);
  });

  it("rechecks on the brief clock and clears snoozed or settled decisions without duplicate alerts", async () => {
    let until=0, settled=false;
    const s:ReturnType<typeof setup> = setup({decisions:(_threadId,_needs,at)=>({
      decisions: settled || until>at ? [] : [{id:"one",version:"v1",kind:"question",title:"Choose one",
        botId:s.chief.id,threadId:s.thread()}],
      otherNeeds:[],linked:new Set<string>(),wakeAt:until>at ? until : undefined,
    })});
    await s.brief.active("desktop","UTC");
    expect(s.shown()).toContain("Choose one");
    until=s.now()+60000;
    s.brief.tick();
    await new Promise(resolve=>setTimeout(resolve,0));
    expect(s.shown()).not.toContain("Choose one");
    s.restart();
    expect(s.brief.nextWakeAt()).toBe(until);
    settled=true;
    s.advance(60001);
    s.brief.tick();
    await new Promise(resolve=>setTimeout(resolve,0));
    expect(s.brief.nextWakeAt()).toBeNull();
    expect(s.shown()).not.toContain("Choose one");
    expect(s.notified).toHaveLength(1);
  });

  it("projects at most three decisions once, opens their chats and respects suppression and settlement", async () => {
    const needsYou: NeedsYouItem[] = [];
    const decisions = vi.fn<NonNullable<BriefDeps["decisions"]>>((_id,needs)=>({
      decisions: needs.flatMap(item=>item.kind==="question" ? [{...item,title:item.text,version:"1"}] : []),
      linked: new Set<string>(),otherNeeds:[],
    }));
    const s = setup({decisions,needsYou});
    for (let i=1;i<=4;i++) needsYou.push({kind:"question",botId:s.chief.id,threadId:s.thread(),id:String(i),at:i,text:"Decision "+i});
    s.watch(false);
    await s.brief.refresh();
    expect(decisions).not.toHaveBeenCalled();
    expect(s.notified).toEqual([]);
    s.watch(true);
    await s.brief.active("desktop");
    await s.brief.refresh();
    expect(s.shown()).toContain("brief.card.decisions");
    expect(s.shown()).not.toContain("Decision 4");
    expect(s.shown().match(/open_thread/g)).toHaveLength(3);
    expect(s.notified).toHaveLength(1);
    expect(s.notified[0]).not.toContain("Decision 1");
    needsYou.length=0;
    await s.brief.refresh();
    expect(s.shown()).not.toContain("brief.card.decisions");
    expect(s.notified).toHaveLength(1);
  });
  it.each(["completed", "failed"] as const)("includes a routine %s just after local midnight", async (status) => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "sign-in", at: 0, instanceId: "claude", botIds: [] }] });
    s.advance(21_643);
    const run = (name: string, finishedAt: number): RoutineRun => ({
      id: name, routineId: name, routineName: name, target: "bot", botId: s.chief.id, runOn: "maus",
      scheduledFor: finishedAt, status, manual: false, createdAt: finishedAt, finishedAt,
    });
    s.runs.push(run("Before midnight", Date.parse("2026-10-22T03:59:59.999Z")), run("After midnight", Date.parse("2026-10-22T04:00:00.001Z")));
    await s.brief.active("desktop", "America/New_York", "en");
    expect(s.shown()).toContain("After midnight");
    expect(s.shown()).not.toContain("Before midnight");
  });

  it("counts only the emails it leaves out, and still says how many new ones wait", () => {
    const emails = Array.from({ length: 8 }, (_, at) => ({ messageId: `m${at}`, threadId: `t${at}`, from: `Sender ${at} <s${at}@x.test>`, subject: `Subject ${at}`, needsReply: false }));
    const shown = JSON.stringify(briefCard({ now: Date.parse("2026-10-22T08:00:00Z"), timeZone: "UTC", intro: false, needs: [], meetings: null, emails, waiting: 3, routines: [] }).card);
    expect(shown).toContain("and 2 more");
    expect(shown).toContain(ENGLISH_BRIEF.waitingCount(3));
  });

  it("offers the night's ideas as plain text on the first open of the day, without a notification", async () => {
    const s = setup({ ideas: ["Make the Friday report a routine", "<b>Save</b> the draft checklist as a skill"] });
    expect((await s.brief.active("desktop", "UTC")).open).toEqual({ botId: s.chief.id, threadId: s.thread() });
    const root = s.card()!.widget!.root;
    expect(s.shown()).toContain('"value":"Ideas"');
    expect(s.shown()).toContain("Make the Friday report a routine");
    expect(s.shown()).toContain("Noticed across 3 chats");
    expect(JSON.stringify(root)).not.toMatch(/"type":"(?:Button|Link|Image|Html)"[^}]*Save/);
    expect(s.notified).toEqual([]);
  });

  it("shows ideas after routines, counts them in the summary, and leaves the section out when there are none", () => {
    const facts = { now: Date.parse("2026-10-22T08:00:00Z"), timeZone: "UTC", intro: false, needs: [], meetings: null, emails: [], routines: [] };
    const none = briefCard(facts);
    expect(JSON.stringify(none.card)).not.toContain(ENGLISH_BRIEF.ideas);
    const many = briefCard({ ...facts, ideas: Array.from({ length: 7 }, (_, i) => ({ text: `Idea ${i}`, note: ENGLISH_BRIEF.noticedAcross(4) })) });
    expect(JSON.stringify(many.card)).toContain("and 1 more");
    expect(JSON.stringify(many.summary)).toContain("7 ideas");
  });

  it("is not there while it has nothing for the person, so an open never takes the screen for an empty card", async () => {
    const needsYou: NeedsYouItem[] = [];
    const s = setup({ needsYou });
    expect(await s.brief.active("desktop", "UTC")).toEqual({ returned: false });
    expect(s.card()).toBeUndefined();
    // Something needs the person later that day: a ping while they use the app neither posts the brief nor opens it.
    needsYou.push({ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] });
    s.advance(5 * MINUTE);
    expect(await s.brief.active("desktop")).toEqual({ returned: false });
    expect(s.card()).toBeUndefined();
    // A check's news posts it, still without taking the screen.
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [{ app: "gmail", signedOut: false }] });
    expect(s.shown()).toContain("Couldn't read Gmail");
    expect(s.shown()).toContain(ENGLISH_BRIEF.intro);
    s.advance(5 * MINUTE);
    expect(await s.brief.active("desktop")).toEqual({ returned: false });
  });

  it("shows on the first open of a day, saying what it does, and once more only after three hours away", async () => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    expect(await s.brief.active("desktop", "UTC")).toEqual({ returned: false, open: { botId: s.chief.id, threadId: s.thread() } });
    expect(s.shown()).toContain(ENGLISH_BRIEF.intro);
    expect(s.shown()).toContain("Claude is signed out");
    const first = s.card()!;
    s.advance(30 * MINUTE);
    expect(await s.brief.active("desktop")).toEqual({ returned: false });
    s.advance(AWAY_MS);
    expect(await s.brief.active("desktop")).toMatchObject({ returned: true, open: { threadId: s.thread() } });
    expect(s.card()!.id).toBe(first.id);
    expect(s.card()!.widget!.rev ?? 0).toBe(0);
    expect(s.shown()).toContain(ENGLISH_BRIEF.intro);
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [{ app: "gmail", signedOut: false }] });
    expect(s.card()!.id).toBe(first.id);
    expect(s.card()!.widget!.rev).toBe(1);
  });

  it("keeps its home chat when the person starts a newer one, and posts a new card the next day", async () => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    await s.brief.active("desktop", "UTC");
    const home = s.thread();
    const first = s.card()!.id;
    s.store.createTask(s.chief.id, "A newer chat", true);
    s.advance(24 * 60 * MINUTE);
    await s.brief.active("desktop");
    const today = s.store.messagesFor(home).findLast((message) => message.serverCard)!;
    expect(today.id).not.toBe(first);
    expect(today.widget!.root.title).toBe("Your brief");
    expect(JSON.stringify(today.widget!.root)).not.toContain(ENGLISH_BRIEF.intro);
  });

  it("gives the newest card, an earlier day's until today's is posted", async () => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    expect(s.brief.latestCard()).toBeUndefined();
    await s.brief.active("desktop", "UTC");
    const first = s.card()!.id;
    expect(s.brief.latestCard()).toEqual({ threadId: s.thread(), messageId: first });
    s.advance(24 * 60 * MINUTE);
    expect(s.brief.latestCard()).toEqual({ threadId: s.thread(), messageId: first });
    await s.brief.active("desktop");
    expect(s.card()!.id).not.toBe(first);
    expect(s.brief.latestCard()).toEqual({ threadId: s.thread(), messageId: s.card()!.id });
  });

  it("speaks the language set in Settings, dates included", async () => {
    const s = setup({ language: "pt-BR", needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    await s.brief.active("desktop", "UTC");
    s.notified.length = 0;
    s.items.set("chk-1", { mail: [ada], prep: [] });
    await s.brief.consume(s.watchRun("chk-1", '{"important": [{"id": "m1", "why": "Ada precisa dos números.", "needsReply": true}], "prep": []}'), "turn-1");
    const root = s.rows().findLast((message) => message.serverCard && message.widget?.root.title === "Seu resumo")!.widget!.root as WidgetRoot;
    const shown = JSON.stringify(root);
    expect(shown).toContain("quinta-feira, 22 de outubro");
    expect(shown).toContain("Precisa da sua atenção");
    expect(shown).toContain("Aguardando sua resposta · Ada precisa dos números.");
    expect(shown).toContain("Sessão encerrada em Claude");
    expect(shown).not.toMatch(/Needs you|Waiting on your reply|Thursday/);
    expect(widgetActions(root).map((entry) => entry.label)).toEqual(expect.arrayContaining(["Criar rascunho de resposta para Ada", "Abrir no Gmail", "Dispensar o e-mail de Ada"]));
    expect(s.notified).toEqual(["Seu resumo: 2 precisam de você"]);
  });

  it("follows the language the person's app shows over the server's, and switches today's card in place", async () => {
    const s = setup({ language: "pt-br", needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    await s.brief.active("desktop", "UTC", "es");
    const title = () => s.rows().findLast((message) => message.serverCard)!.widget!.root.title;
    const first = s.rows().findLast((message) => message.serverCard)!.id;
    expect(title()).toBe("Tu resumen");
    s.advance(2 * MINUTE);
    expect(await s.brief.active("desktop", "UTC", "de")).toEqual({ returned: false });
    expect(title()).toBe("Dein Überblick");
    expect(s.rows().filter((message) => message.serverCard).map((message) => message.id)).toEqual([first]);
    s.restart();
    await s.brief.refresh();
    expect(title()).toBe("Dein Überblick");
  });

  it("does not tell the person again about the same rows when only the language changed", async () => {
    const options = { language: "es", needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] as NeedsYouItem[] };
    const s = setup(options);
    await s.brief.active("desktop", "UTC");
    expect(s.notified).toEqual(["Tu resumen: 1 te necesita"]);
    options.language = "de";
    await s.brief.refresh();
    expect(s.rows().findLast((message) => message.serverCard)!.widget!.root.title).toBe("Dein Überblick");
    expect(s.notified).toHaveLength(1);
  });

  it("a routine run that published a page offers Open page, which opens the page itself, beside Open for its chat", async () => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    const PAGE = "https://abcdefghijklmnopqrstuvwxyz.mausbot.page/";
    const run = (id: string, name: string, card?: "live" | "unpublished"): RoutineRun => {
      const threadId = s.store.createTask(s.chief.id, name, false)!.threadId, startedAt = Date.now();
      if (card) s.store.appendMessage(threadId, { role: "bot", kind: "text", text: `Published “Sales”: ${PAGE}`, publishedPage: { state: card, title: "Sales", pageId: "abcdefghijklmnopqrstuvwxyz", url: PAGE } });
      s.store.appendMessage(threadId, { role: "bot", kind: "text", text: "Updated the dashboard." });
      return { id, routineId: id, routineName: name, target: "bot", botId: s.chief.id, runOn: "maus", scheduledFor: s.now(), status: "completed", manual: false,
        threadId, createdAt: startedAt, startedAt, finishedAt: Date.now(), output: "Updated the dashboard." };
    };
    s.runs.push(run("dash", "Refresh the sales dashboard", "live"), run("gone", "Old dashboard", "unpublished"), run("plain", "Tidy my inbox"));
    await s.brief.active("desktop", "UTC");
    const actions = widgetActions(s.card()!.widget!.root as WidgetRoot).map((entry) => [entry.label, entry.action.type, entry.action.payload]);
    expect(actions.filter(([, type]) => type === "open_url")).toEqual([["Open page", "open_url", { url: PAGE }]]);
    expect(actions.filter(([, type]) => type === "open_thread")).toHaveLength(3);
  });

  it("takes a routine's real run for its latest, not a row that only counts occurrences skipped behind it", async () => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    const base = { routineId: "tidy", routineName: "Tidy my inbox", target: "bot" as const, botId: s.chief.id, runOn: "maus" as const, manual: false };
    const done: RoutineRun = { ...base, id: "done", scheduledFor: s.now(), status: "completed", createdAt: s.now(), finishedAt: s.now() + 1_000, output: "Filed twelve emails." };
    const counted: RoutineRun = { ...base, id: "counted", scheduledFor: s.now() + 500, status: "missed", createdAt: s.now() + 500, finishedAt: s.now() + 2_000, seenAt: s.now() + 500,
      error: "Skipped because the previous run of this routine is still running", skipped: { count: 1, firstAt: s.now() + 500, lastAt: s.now() + 500, behind: "done" } };
    s.runs.push(done, counted);
    await s.brief.active("desktop", "UTC");
    expect(s.shown()).toContain("Filed twelve emails.");
    expect(s.shown()).not.toContain("Skipped because");
    expect(s.shown()).not.toContain("missed");
  });

  it("a watch run's answer becomes rows and a prep card, and tells the person once", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    s.notified.length = 0;
    s.items.set("chk-1", { mail: [ada], prep: [{ key: "uid-1", event: { ...standup, start: s.now() + 60 * MINUTE, end: s.now() + 90 * MINUTE } }] });
    await s.brief.consume(s.watchRun("chk-1", '{"important": [{"id": "m1", "why": "Ada needs the numbers by Friday.", "needsReply": true}], "prep": [{"id": "uid-1", "brief": "Ada runs it."}]}'), "turn-1");
    expect(s.kept).toEqual(["chk-1"]);
    expect(s.shown()).toContain("Ada: Q3 numbers");
    expect(s.shown()).toContain("Waiting on your reply · Ada needs the numbers by Friday.");
    const actions = widgetActions(s.card()!.widget!.root as WidgetRoot).map((entry) => [entry.label, entry.action.type]);
    expect(actions).toEqual(expect.arrayContaining([["Draft a reply to Ada", "draft_reply"], ["Dismiss Ada's email", "dismiss_row"], ["Open in Gmail", "open_url"]]));
    const prep = s.rows().find((message) => message.widget?.root.title === "Prep: Standup")!;
    expect(prep.serverCard).toBe(true);
    expect(s.notified).toEqual(["Prep ready: Standup, Today, 9:00 AM to 9:30 AM", "Your brief: 1 needs you"]);
    await s.brief.refresh();
    expect(s.notified).toHaveLength(2);
  });

  it("opens a Gmail email in the connected Gmail account, not the browser's first one", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), gmail: { connected: true, address: "me@x.test" }, picked: [{ email: { ...ada, at: s.now() - 5 * MINUTE }, why: "Due Friday.", needsReply: true }], trouble: [] });
    const opens = widgetActions(s.card()!.widget!.root as WidgetRoot).filter((entry) => entry.action.type === "open_url").map((entry) => [entry.label, entry.action.payload]);
    expect(opens).toEqual([["Open in Gmail", { url: "https://mail.google.com/mail/?authuser=me%40x.test#all/t1" }]]);
  });

  it("opens each Gmail email in the account of the routine that found it, and names none when that is unknown", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    s.addresses.set("chk-work", "work@x.test");
    s.items.set("chk-work", { mail: [{ ...ada, at: s.now() - 5 * MINUTE }], prep: [] });
    await s.brief.consume(s.watchRun("chk-work", '{"important": [{"id": "m1", "why": "Due Friday.", "needsReply": true}], "prep": []}'), "turn-1");
    const grace: EmailHeader = { id: "m2", threadId: "t2", at: s.now() - 4 * MINUTE, from: "Grace <grace@x.test>", subject: "Plan", preview: "Look?" };
    await s.brief.report({ routine: {} as never, at: s.now(), picked: [{ email: grace, why: "Due Monday.", needsReply: true }], trouble: [] });
    const opens = widgetActions(s.card()!.widget!.root as WidgetRoot).filter((entry) => entry.action.type === "open_url").map((entry) => entry.action.payload);
    expect(opens).toEqual(expect.arrayContaining([{ url: "https://mail.google.com/mail/?authuser=work%40x.test#all/t1" }, { url: "https://mail.google.com/mail/#all/t2" }]));
    expect(opens).toHaveLength(2);
  });

  it("an answer that is not the JSON asked for fails the run and posts nothing", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    const before = s.rows().length;
    s.items.set("chk-1", { mail: [ada], prep: [] });
    await s.brief.consume(s.watchRun("chk-1", "Sure! Ada wants the Q3 numbers."), "turn-1");
    expect(s.failed).toEqual([["run-chk-1", expect.stringContaining("could not be read")]]);
    expect(s.kept).toEqual([]);
    expect(s.rows().length).toBe(before);
  });

  it("Dismiss is the owner's, on the brief only, starts no turn, and the next sort hears the sender", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    s.items.set("chk-1", { mail: [ada], prep: [] });
    await s.brief.consume(s.watchRun("chk-1", '{"important": [{"id": "m1", "why": "Needs a reply.", "needsReply": false}]}'), "turn-1");
    const card = s.card()!;
    const dismiss = { type: "dismiss_row", payload: { messageId: "m1" } };
    expect(s.brief.serverPress(s.chief, s.thread(), card.id, dismiss, guest)).toBe("refused");
    expect(s.brief.serverPress({ id: "someone-else" }, s.thread(), card.id, dismiss, owner)).toBeNull();
    expect(s.brief.serverPress(s.chief, s.thread(), card.id, { type: "draft_reply", payload: { messageId: "m1" } }, owner)).toBeNull();
    const other = s.rows().findLast((message) => message.serverCard && message.id !== card.id);
    if (other) expect(s.brief.serverPress(s.chief, s.thread(), other.id, dismiss, owner)).toBeNull();
    const posted = s.store.appendMessage(s.thread(), { role: "bot", kind: "widget", serverCard: true, text: "x", widget: { ...card.widget!, root: { ...card.widget!.root, title: "Another card" } } });
    expect(s.brief.serverPress(s.chief, s.thread(), posted.id, dismiss, owner)).toBeNull();
    expect(s.brief.serverPress(s.chief, s.thread(), card.id, dismiss, owner)).toBe("handled");
    await vi.waitFor(() => expect(s.shown()).not.toContain("Q3 numbers"));
    expect(s.brief.dismissedFrom()).toEqual(["ada@x.test"]);
    // Nothing is left on it, so coming back does not open it.
    s.advance(AWAY_MS);
    expect(await s.brief.active("desktop")).toEqual({ returned: true });
    s.restart();
    expect(s.brief.dismissedFrom()).toEqual(["ada@x.test"]);
  });

  it("Dismiss on an earlier day's brief takes the row off today's, with no turn, after a restart too", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    s.items.set("chk-1", { mail: [ada], prep: [] });
    await s.brief.consume(s.watchRun("chk-1", '{"important": [{"id": "m1", "why": "Needs a reply.", "needsReply": false}]}'), "turn-1");
    const yesterday = s.card()!;
    s.advance(24 * 60 * MINUTE);
    await s.brief.active("desktop");
    expect(s.card()!.id).not.toBe(yesterday.id);
    expect(s.shown()).toContain("Q3 numbers");
    s.restart();
    // Sorted again after the restart, so the row is on today's card before the press and only the press takes it off.
    s.items.set("chk-2", { mail: [ada], prep: [] });
    await s.brief.consume(s.watchRun("chk-2", '{"important": [{"id": "m1", "why": "Needs a reply.", "needsReply": false}]}'), "turn-1");
    expect(s.failed).toEqual([]);
    expect(s.shown()).toContain("Q3 numbers");
    const dismiss = { type: "dismiss_row", payload: { messageId: "m1" } };
    expect(s.brief.serverPress(s.chief, s.thread(), yesterday.id, dismiss, guest)).toBe("refused");
    expect(s.brief.serverPress({ id: "someone-else" }, s.thread(), yesterday.id, dismiss, owner)).toBeNull();
    expect(s.brief.serverPress(s.chief, s.thread(), yesterday.id, dismiss, owner)).toBe("handled");
    await vi.waitFor(() => expect(s.shown()).not.toContain("Q3 numbers"));
  });

  it("a Draft a reply press carries the email as records, by its id only", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    s.items.set("chk-1", { mail: [ada], prep: [] });
    await s.brief.consume(s.watchRun("chk-1", '{"important": [{"id": "m1", "why": "Needs a reply.", "needsReply": true}]}'), "turn-1");
    const records = s.brief.pressRecords(s.chief, { type: "draft_reply", payload: { messageId: "m1" } })!;
    expect(records).toContain("[Records from Gmail.");
    expect(records).toContain("from Ada <ada@x.test>");
    expect(records).toContain("Do not send it.");
    expect(s.brief.pressRecords(s.chief, { type: "draft_reply", payload: { messageId: "forged" } })).toBeNull();
  });

  it("posts the 10-minute reminder with no AI, says when a read failed, and lists what only the person can fix", async () => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), meetings: [{ ...standup, start: s.now() + 9 * MINUTE, end: s.now() + 40 * MINUTE }], clashes: [],
      remind: [{ ...standup, start: s.now() + 9 * MINUTE, end: s.now() + 40 * MINUTE }], trouble: [{ app: "gmail", signedOut: true }] });
    expect(s.rows().some((message) => message.serverCard && message.widget?.root.title === "Standup with Ada in 9 minutes")).toBe(true);
    expect(s.shown()).toContain("Couldn't read Gmail");
    expect(s.shown()).toContain("Reconnect Gmail in Connected apps.");
    expect(s.shown()).toContain("Claude is signed out");
    expect(s.shown()).toContain("8:09 AM · Standup");
  });

  it("points to Connected apps when one of several accounts was read and refused", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [{ app: "gmail", signedOut: false, severalAccounts: true }] });
    expect(s.shown()).toContain("Reconnect Gmail in Connected apps.");
    expect(s.shown()).not.toContain("I'll try again soon.");
  });

  it("waits for a busy chat instead of writing into a turn", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    s.busy(true);
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [{ app: "gmail", signedOut: false }] });
    expect(s.shown()).not.toContain("Couldn't read Gmail");
    s.busy(false);
    s.brief.tick();
    await vi.waitFor(() => expect(s.shown()).toContain("Couldn't read Gmail"));
  });

  it("is not there while its routine is paused or deleted: that is its off switch", async () => {
    const s = setup({ needsYou: [{ kind: "signed-out", id: "x", at: 0, instanceId: "claude", botIds: [] }] });
    s.watch(false);
    expect(await s.brief.active("desktop", "UTC")).toEqual({ returned: false });
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [{ app: "gmail", signedOut: true }] });
    expect(s.card()).toBeUndefined();
    s.watch(true);
    s.advance(AWAY_MS);
    expect(await s.brief.active("desktop")).toMatchObject({ returned: true, open: { threadId: s.thread() } });
  });

  it("is never there on a hosted team workspace or a Team Cloud", async () => {
    const s = setup({ hosted: true });
    expect(await s.brief.active("desktop", "UTC")).toEqual({ returned: false });
    expect(s.card()).toBeUndefined();
  });

  it("names Outlook in read trouble and press records for Outlook emails", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    const outlookEmail: EmailHeader = { id: "o1", threadId: "conv-1", at: s.now() - 5 * MINUTE, from: "Bob <bob@outlook.test>", subject: "Invoice", preview: "Due Friday", app: "outlook" };
    await s.brief.report({ routine: {} as never, at: s.now(), picked: [{ email: outlookEmail, why: "Due Friday.", needsReply: true }], trouble: [{ app: "outlook", signedOut: true }] });
    expect(s.shown()).toContain("Couldn't read Outlook");
    expect(s.shown()).toContain("Reconnect Outlook in Connected apps.");
    const records = s.brief.pressRecords(s.chief, { type: "draft_reply", payload: { messageId: "o1" } });
    expect(records).toContain("[Records from Outlook.");
    expect(records).toContain("Outlook draft");
  });

  it("opens an Outlook email in Outlook, never in Gmail", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    const webLink = "https://outlook.live.com/owa/?ItemID=o1&exvsurl=1&viewmodel=ReadMessageItem";
    const linked: EmailHeader = { id: "o1", threadId: "conv-1", at: s.now() - 5 * MINUTE, from: "Bob <bob@outlook.test>", subject: "Invoice", preview: "Due Friday", app: "outlook", link: webLink };
    const unlinked: EmailHeader = { id: "o2", threadId: "conv-2", at: s.now() - 5 * MINUTE, from: "Cy <cy@outlook.test>", subject: "Quote", preview: "Due Monday", app: "outlook" };
    await s.brief.report({ routine: {} as never, at: s.now(), picked: [{ email: linked, why: "Due Friday.", needsReply: true }, { email: unlinked, why: "Due Monday.", needsReply: true }], trouble: [] });
    const opens = widgetActions(s.card()!.widget!.root as WidgetRoot).filter((entry) => entry.action.type === "open_url").map((entry) => [entry.label, entry.action.payload]);
    expect(opens).toEqual([["Open in Outlook", { url: webLink }]]);
    expect(s.shown()).not.toContain("mail.google.com");
  });
});

/** Gmail threads and Outlook messages by id, changed in place by a test. */
function mailSession(threads: Record<string, ThreadMessage[]>, outlook: Record<string, EmailHeader | null> = {}): ReadSession {
  return {
    events: async () => [], emails: async () => ({ emails: [], more: false }), message: async () => null, address: async () => "me@x.test",
    thread: async (threadId) => threads[threadId] ?? [], outlookMessage: async (id) => outlook[id] ?? null,
  };
}

describe("the brief's email rows", () => {
  const bob: EmailHeader = { id: "o1", threadId: "conv-1", at: 0, from: "Bob <bob@outlook.test>", subject: "Invoice", preview: "Due Friday", app: "outlook" };

  it("never lists mail already read or sent from a no-reply address", async () => {
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], picked: [
      { email: { ...ada, id: "m-read", threadId: "t-read", subject: "Already read", unread: false }, why: "Seen.", needsReply: true },
      { email: { ...ada, id: "m-shop", threadId: "t-shop", from: "Shop <no-reply@shop.test>", subject: "Your order shipped" }, why: "Shipped.", needsReply: false },
      { email: { ...ada, id: "m-bounce", threadId: "t-bounce", from: "MAILER-DAEMON@mx.test", subject: "Undeliverable" }, why: "Bounced.", needsReply: false },
      { email: { ...ada, unread: true }, why: "Ada needs the numbers.", needsReply: true },
    ] });
    expect(s.shown()).toContain("Ada: Q3 numbers");
    expect(s.shown()).not.toMatch(/Already read|Your order shipped|Undeliverable/);
  });

  it("drops a row once the person has read the mail, in Gmail or Outlook", async () => {
    const threads: Record<string, ThreadMessage[]> = { t1: [{ id: "m1", at: 0, from: "ada@x.test", unread: true }] };
    const outlook: Record<string, EmailHeader | null> = { o1: { ...bob, unread: true } };
    const session = mailSession(threads, outlook);
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session, picked: [{ email: ada, why: "Ada needs the numbers.", needsReply: true }, { email: bob, why: "Due Friday.", needsReply: false }] });
    expect(s.shown()).toContain("Ada: Q3 numbers");
    expect(s.shown()).toContain("Invoice");

    threads.t1 = [{ id: "m1", at: 0, from: "ada@x.test", unread: false }];
    outlook.o1 = { ...bob, unread: false };
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session });
    expect(s.shown()).not.toContain("Q3 numbers");
    expect(s.shown()).not.toContain("Invoice");
  });

  it("keeps a row whose read state the app did not say, waiting on a reply until the person replies after it", async () => {
    const threads: Record<string, ThreadMessage[]> = { t1: [{ id: "m1", at: 0, from: "ada@x.test" }] };
    const session = mailSession(threads);
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session, picked: [{ email: ada, why: "Ada needs the numbers.", needsReply: true }] });
    expect(s.shown()).toContain("Waiting on your reply · Ada needs the numbers.");

    threads.t1 = [...threads.t1!, { id: "m2", at: 1, from: "me@x.test" }];
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session });
    expect(s.shown()).not.toContain("Q3 numbers");
  });

  it("does not say an email waits on a reply when the person already wrote in its thread before it", async () => {
    const at = Date.parse("2026-10-22T07:00:00Z");
    const session = mailSession({ t1: [{ id: "m0", at: at - 60 * MINUTE, from: "me@x.test" }, { id: "m1", at, from: "ada@x.test", unread: true }] });
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session, picked: [{ email: { ...ada, at, subject: "Re: Q3 numbers" }, why: "Ada says thanks.", needsReply: true }] });
    expect(s.shown()).toContain("Ada: Re: Q3 numbers");
    expect(s.shown()).toContain("Ada says thanks.");
    expect(s.shown()).not.toContain("Waiting on your reply");
  });

  it("still follows up Gmail rows when Outlook can't be read", async () => {
    const session: ReadSession = { ...mailSession({ t1: [{ id: "m1", at: 0, from: "ada@x.test", unread: false }] }), outlookMessage: async () => { throw new Error("signed out"); } };
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], picked: [{ email: bob, why: "Due Friday.", needsReply: true }, { email: ada, why: "Ada needs the numbers.", needsReply: true }] });
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session });
    expect(s.shown()).toContain("Invoice");
    expect(s.shown()).not.toContain("Q3 numbers");
  });

  it("does not let rows of an app it can't read use up the reads for other rows", async () => {
    const session: ReadSession = { ...mailSession({ t1: [{ id: "m1", at: 0, from: "ada@x.test", unread: false }] }), outlookMessage: async () => { throw new Error("signed out"); } };
    const outlookRows = Array.from({ length: 10 }, (_, n) => ({ email: { ...bob, id: `o${n}`, threadId: `conv-${n}`, subject: `Invoice ${n}` }, why: "Due Friday.", needsReply: true }));
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], picked: [...outlookRows, { email: ada, why: "Ada needs the numbers.", needsReply: false }] });
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session });
    expect(s.shown()).not.toContain("Q3 numbers");
  });

  it("drops a row it stopped calling waiting once the person replies after it", async () => {
    const at = Date.parse("2026-10-22T07:00:00Z");
    const threads: Record<string, ThreadMessage[]> = { t1: [{ id: "m0", at: at - 60 * MINUTE, from: "me@x.test" }, { id: "m1", at, from: "ada@x.test" }] };
    const session = mailSession(threads);
    const s = setup();
    await s.brief.active("desktop", "UTC");
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session, picked: [{ email: { ...ada, at, subject: "Re: Q3 numbers" }, why: "Ada says thanks.", needsReply: true }] });
    expect(s.shown()).toContain("Ada says thanks.");
    expect(s.shown()).not.toContain("Waiting on your reply");

    threads.t1 = [...threads.t1!, { id: "m2", at: at + MINUTE, from: "me@x.test" }];
    await s.brief.report({ routine: {} as never, at: s.now(), trouble: [], session });
    expect(s.shown()).not.toContain("Q3 numbers");
  });

  it("checks a watch run's picks the same way before showing them", async () => {
    const at = Date.parse("2026-10-22T07:00:00Z");
    const s = setup({ session: mailSession({ t1: [{ id: "m0", at: at - 60 * MINUTE, from: "me@x.test" }, { id: "m1", at, from: "ada@x.test" }] }) });
    await s.brief.active("desktop", "UTC");
    s.items.set("chk-1", { mail: [{ ...ada, at }, { ...ada, id: "m-shop", threadId: "t-shop", from: "noreply@shop.test", subject: "Your order shipped" }], prep: [] });
    await s.brief.consume(s.watchRun("chk-1", '{"important": [{"id": "m1", "why": "Ada says thanks.", "needsReply": true}, {"id": "m-shop", "why": "Shipped.", "needsReply": false}], "prep": []}'), "turn-1");
    expect(s.shown()).toContain("Ada says thanks.");
    expect(s.shown()).not.toContain("Waiting on your reply");
    expect(s.shown()).not.toContain("Your order shipped");
  });
});
