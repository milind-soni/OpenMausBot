import { describe, expect, it } from "vitest";
import type { Bot, Group, Message } from "@/state/store";
import { botPreview, groupPreview, lastLine, lastPreviewable, serverCardText, shortPreview, waitingHandoffPreview, waitingPreview } from "./sidebar-preview";
import { FOLLOWUP_ENGLISH } from "../../shared/helper-followup";
import { NEEDS_YOU_WINDOW_MS } from "../../shared/today";
import { setLocale } from "@/lib/i18n";
import { WAIT_MESSAGES, waitSourceRefusal } from "../../server/routes/waits";

let at = 0;
const message = (fields: Partial<Message>): Message => ({ id: `m${++at}`, at, role: "bot", kind: "text", ...fields }) as Message;
const screen = () => message({ kind: "screen", png: "frame", mime: "image/jpeg" });
const bot = { id: "ada", name: "Ada", messages: [], busy: false } as unknown as Bot;

describe("sidebar previews", () => {
  it("says what a waiting bot waits for when it handed the person a step, and the plain wait otherwise", () => {
    const waiting = { ...bot, activity: "waiting-on-you" } as Bot;
    const step = (instruction: string, fields: object = {}) => message({ kind: "signin", signIn: { url: "", site: "", place: "browser", instruction, ...fields } } as Partial<Message>);
    expect(botPreview(waiting, [step("Sign in to GitHub."), step("Approve the payment.")], [], false)).toBe("Waiting for you: Approve the payment.");
    expect(botPreview(waiting, [step("Sign in to GitHub."), step("Approve the payment.", { done: true })], [], false)).toBe("Waiting for you: Sign in to GitHub.");
    expect(waitingHandoffPreview([step("Sign in to GitHub.", { expired: true })])).toBeNull();
    expect(botPreview(waiting, [message({ text: "Which one?" })], [], false)).toBe("Waiting for you…");
  });

  it("names the open card a waiting bot rests on, so the person can find it", () => {
    const waiting = { ...bot, activity: "waiting-on-you" } as Bot;
    const card = (fields: object) => message({ kind: "options", at: Date.now(), card: { title: "", options: ["Save"], requestId: "r", ...fields } } as Partial<Message>);
    const proposal = card({ title: "Save skill \"Weekly report\"?", skillRequest: {} });
    expect(botPreview(waiting, [proposal, message({ role: "user", text: "thanks" }), message({ text: "Done." })], [], false)).toBe("Waiting for you: Save skill \"Weekly report\"?");
    expect(botPreview(waiting, [message({ kind: "connector", at: Date.now(), connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "k" } } as Partial<Message>)], [], false)).toBe("Waiting for you: Gmail");
    expect(botPreview(waiting, [card({ subtitle: "Which day?" }), message({ role: "user", text: "Friday" })], [], false)).toBe("Waiting for you…");
  });

  it("names only a card still inside the Needs you window, as the server does", () => {
    const now = 30 * 24 * 60 * 60_000;
    const proposal = (age: number) => message({ kind: "options", at: now - age, card: { title: "Save skill \"Weekly report\"?", options: ["Save"], requestId: "r", skillRequest: {} } } as Partial<Message>);
    expect(waitingPreview([proposal(60_000)], now)).toBe("Waiting for you: Save skill \"Weekly report\"?");
    expect(waitingPreview([proposal(NEEDS_YOU_WINDOW_MS)], now)).toBe("Waiting for you…");
  });

  it("keeps a few words of a long last message for a Simple row's summary", () => {
    expect(shortPreview("  One\n two   three  ")).toBe("One two three");
    expect(shortPreview("one two three four five", 3)).toBe("one two three…");
    expect(shortPreview("")).toBe("");
  });

  it("shows a bot's reply, not the screen frame its computer turn ended with", () => {
    const visible = [message({ role: "user", text: "Paint a sunset" }), message({ text: "I painted a sunset in JS Paint." }), screen()];
    expect(botPreview(bot, visible, [], false)).toBe("I painted a sunset in JS Paint.");
    expect(botPreview(bot, [...visible, message({ kind: "digest", text: "[digest]" }), screen()], [], false)).toBe("I painted a sunset in JS Paint.");
  });

  it("shows nothing for a conversation that holds only screen frames", () => {
    expect(botPreview(bot, [screen(), screen()], [], false)).toBe("");
    expect(lastPreviewable([screen(), message({ kind: "compaction" })])).toBeUndefined();
  });

  const step = (name: string) => message({ kind: "activity", tool: { name, ok: true } } as Partial<Message>);

  it("quotes the bot in Simple mode when its newest line is a step that went fine, and keeps the step in Advanced", () => {
    const visible = [message({ role: "user", text: "Tidy my inbox" }), message({ text: "Archived 31 newsletters." }), step("Bash")];
    expect(botPreview(bot, visible, [], false)).toBe("Archived 31 newsletters.");
    expect(botPreview(bot, visible, [], true)).toBe("Bash");
    expect(botPreview(bot, [message({ role: "user", text: "Tidy my inbox" }), step("Bash")], [], false)).not.toBe("Tidy my inbox");
    expect(botPreview(bot, [message({ text: "Earlier reply" }), message({ role: "user", text: "Tidy my inbox" }), step("Bash")], [], false)).not.toBe("Earlier reply");
  });

  const card = (label: string, followUp: string) => message({ kind: "options", card: { title: "", options: [], waitRequest: { waitId: label, label, followUp } } } as unknown as Partial<Message>);

  it("quotes a wait's note in Simple mode after a step that went fine, but not a person's line written the same way", () => {
    const report = card("report", "Summarize.");
    const note = message({ role: "user", text: "[Wait finished: report] Summarize.", automated: true, waitId: "report" } as Partial<Message>);
    expect(botPreview(bot, [report, note], [], false)).toBe("Following up on the wait: report");
    expect(botPreview(bot, [report, note, step("Read")], [], false)).toBe("Following up on the wait: report");
    expect(botPreview(bot, [report, message({ text: "Earlier reply" }), note, step("Read")], [], false)).toBe("Following up on the wait: report");
    const typed = message({ role: "user", text: "[Wait finished: report] Summarize." });
    expect(botPreview(bot, [report, message({ text: "Earlier reply" }), typed, step("Read")], [], false)).not.toBe("Earlier reply");
    expect(botPreview(bot, [report, message({ text: "Earlier reply" }), typed, step("Read")], [], false)).not.toBe("Following up on the wait: report");
  });

  it("names no wait in the preview when the note's own card is not loaded, a step after it included", () => {
    const text = "[Wait finished: build] prod] Check logs";
    for (const [waitId, other] of [["build", card("build] prod", "Check logs")], ["build] prod", card("build", "prod] Check logs")]] as const) {
      const note = message({ role: "user", text, automated: true, waitId } as Partial<Message>);
      expect(botPreview(bot, [other, note], [], false)).toBe("Following up on a wait");
      expect(botPreview(bot, [other, note, step("Read")], [], false)).toBe("Following up on a wait");
    }
    const bracketed = message({ role: "user", text: "[Wait finished: release [QA] aprovada] Publish.", automated: true } as Partial<Message>);
    expect(botPreview(bot, [bracketed, step("Read")], [], false)).toBe("Following up on a wait");
  });

  it("shows a teammate's list the newest thing said in a group, by first name", () => {
    const group = (said?: Group["said"]) => ({ id: "g", name: "Launch", memberIds: ["ada"], messages: [message({ role: "user", text: "Old line" })], said }) as unknown as Group;
    const line = (said?: Group["said"]) => groupPreview(group(said), [bot], [], false, "p_bob");
    expect(line({ text: "Dates are **fixed**", at: 1, id: "p_ann", name: "Ann Reyes" })).toBe("Ann: Dates are fixed");
    expect(line({ text: "Thanks", at: 1, id: "p_bob", name: "Bob Chen" })).toBe("You: Thanks");
    expect(line({ text: "Here is the plan", at: 1, botId: bot.id, name: "Old name" })).toBe(`${bot.name}: Here is the plan`);
    expect(line({ text: "", at: 1, id: "p_ann", name: "Ann Reyes" })).toBe("Ann: An attachment");
    expect(line()).toBe("");
  });

  it("shows a teammate's list that a bot stopped for an answer in a group, not work that rests on one person", () => {
    const line = (task: object, viewer: string | null = "p_bob") => groupPreview({ id: "g", threadId: "g1", name: "Launch", memberIds: [bot.id], messages: [], said: { text: "Go", at: 1, id: "p_ann", name: "Ann" },
      tasks: [{ threadId: "t1", title: "t1", createdAt: 1, activity: "waiting-on-you", ...task }] } as unknown as Group, [bot], [], false, viewer);
    expect(line({ working: true, busyBotId: bot.id })).toBe("Waiting for you…");
    expect(line({ working: false, busyBotId: null })).toBe("Ann: Go");
    expect(line({ working: true, busyBotId: bot.id }, null)).not.toBe("Waiting for you…");
    const working = (viewer: string | null) => groupPreview({ id: "g", threadId: "g1", name: "Launch", memberIds: [], messages: [], working: true } as unknown as Group, [bot], [], false, viewer);
    expect([working("p_bob"), working(null)]).toEqual(["Working…", "The team is working…"]);
  });

  it("says nothing under a room nobody has written in", () => {
    expect(groupPreview({ id: "g", name: "Corporate", memberIds: ["ada"], messages: [] } as unknown as Group, [bot], [], false)).toBe("");
  });

  it("credits a line the person typed in a group chat to them", () => {
    const typed = message({ role: "user", text: "Summarize the report." });
    const group = (messages: Message[]) => ({ id: "g", name: "Team", memberIds: ["ada"], messages }) as unknown as Group;
    expect(groupPreview(group([typed]), [bot], [], false)).toBe("You: Summarize the report.");
    // A group chat refuses waits (server/routes/waits.ts), so no wait's note reaches one and its preview credits no one here.
    expect(waitSourceRefusal({ owned: true, room: true, depth: 0, handedOff: false, routineRun: false, outsideDriven: false, personStarted: true, guest: false, op: "create" })).toBe(WAIT_MESSAGES.room);
  });

  it("keeps a failed step's error line and a recovery or notice line as they are", () => {
    const failed = [message({ role: "user", text: "Tidy my inbox" }), message({ text: "On it." }), message({ kind: "activity", tool: { name: "error: Gmail is not connected", ok: false } } as Partial<Message>)];
    expect(botPreview(bot, failed, [], false)).toContain("Gmail is not connected");
    const failedTool = [message({ role: "user", text: "Tidy my inbox" }), message({ text: "On it." }), message({ kind: "activity", tool: { name: "Bash", ok: false } } as Partial<Message>)];
    expect(botPreview(bot, failedTool, [], false)).not.toBe("On it.");
    const notice = [message({ role: "user", text: "Tidy my inbox" }), message({ text: "On it." }), step("notice: Switched to a backup model")];
    expect(botPreview(bot, notice, [], false)).toBe("Switched to a backup model");
  });

  it("says a helper's intro card by its first line in the reader's language instead of its stored English title", () => {
    const intro = message({ kind: "options", helperIntro: true, card: { title: "Hi! I'm Ada, your Chief of Staff.", options: [] } } as unknown as Partial<Message>);
    expect(botPreview({ ...bot, chiefOfStaff: true } as Bot, [intro], [], false)).toBe("Hey! I'm Ada. I'm new here.");
    expect(botPreview(bot, [intro], [], false)).toBe("Hi! I'm Ada, your helper for everything here.");
    expect(botPreview({ ...bot, chiefOfStaff: true } as Bot, [intro], [], true), "Advanced mode's one-bubble intro").toBe("Hi, I'm Ada, your helper for everything here.");
    expect(botPreview(bot, [{ ...intro, helperWords: { en: { intro: ["Hi from Acme.", "Pick a model."] } } }], [], false), "the operator's words").toBe("Hi from Acme.");
  });

  it("says MausBot's follow-up as the chat does where the operator has words for it, and else in English", () => {
    const followup = message({ text: "Stored.", helperFollowup: { ai: "none", apps: [], bots: 0, routines: 0 } });
    const preview = (helperWords?: Message["helperWords"]) => botPreview(bot, [message({ kind: "options", helperIntro: true, helperWords }), followup], [], false);
    const words = { en: { followup: { none: "Choose Connect." } }, id: { followup: { none: "Pilih Hubungkan." } } };
    try {
      setLocale("id");
      expect(preview(words)).toBe("Pilih Hubungkan.");
      expect(preview(), "without a file, as it was stored").toBe("Stored.");
      setLocale("ja");
      expect(preview(words), "a language they left out reads their English").toBe("Choose Connect.");
    } finally {
      setLocale("en");
    }
    expect(preview({ id: words.id }), "never the words of a language the reader's chat does not show").toBe(FOLLOWUP_ENGLISH["helperIntro.followup.noAi"]);
  });

  it("quotes the bot in a Simple group chat too", () => {
    const from = { botId: "ada", name: "Ada", color: "green" } as Message["from"];
    const group = { id: "g", name: "Room", messages: [message({ role: "user", text: "Plan the launch" }), message({ text: "Here is the plan.", from }), message({ kind: "activity", tool: { name: "Read", ok: true }, from } as Partial<Message>)] } as unknown as Group;
    expect(groupPreview(group, [bot], [], false)).toBe("Ada: Here is the plan.");
    expect(groupPreview(group, [bot], [], true)).toBe("Ada: Read");
  });

  it("skips screen frames in a group chat's preview too", () => {
    const group = { id: "g", name: "Room", messages: [message({ text: "Done.", from: { botId: "ada", name: "Ada", color: "green" } }), screen()] } as unknown as Group;
    expect(groupPreview(group, [bot], [], false)).toBe("Ada: Done.");
  });
});

describe("a server card in the sidebar", () => {
  const card = {
    kind: "widget", text: "**Your brief** · Thursday, October 22",
    widget: { v: 1, root: { type: "Card", id: "root", title: "Your brief", caption: "Thursday, October 22",
      i18n: { title: { key: "brief.card.title" }, caption: { key: "brief.card.date", params: { date: { at: Date.UTC(2026, 9, 22, 12), style: "longDate", zone: "UTC" } } } }, children: [] } },
  } as unknown as Message;

  it("previews in the reader's language, and as written in English or for a bot's card", () => {
    expect(serverCardText({ ...card, serverCard: true } as Message)).toBeUndefined();
    setLocale("pt-br");
    try {
      expect(serverCardText({ ...card, serverCard: true } as Message)).toBe("**Seu resumo** · quinta-feira, 22 de outubro");
      expect(serverCardText(card)).toBeUndefined();
    } finally {
      setLocale("en");
    }
  });
});

describe("a room's preview when its newest line is a card", () => {
  const from = { botId: "ada", name: "Ada", color: "green" } as Message["from"];
  const group = (messages: Message[]) => ({ id: "g", name: "Room", memberIds: ["ada"], messages }) as unknown as Group;
  const card = (fields: object) => message({ kind: "options", from, card: { title: "", options: ["Allow", "Deny"], ...fields } } as Partial<Message>);

  it("names the card a bot posted, as the bot's own row does", () => {
    const approval = card({ title: "Send on your behalf?", requestId: "r1", tool: "COMPOSIO_PROXY_EXECUTE" });
    const question = card({ title: "Which day should I book?", requestId: "r2", requestType: "question" });
    const earlier = message({ text: "Earlier.", from });
    expect(groupPreview(group([earlier, approval]), [bot], [], false)).toBe("Ada: Send on your behalf?");
    expect(groupPreview(group([earlier, question]), [bot], [], false)).toBe("Ada: Which day should I book?");
  });

  it("says how a settled approval card ended", () => {
    const approved = card({ title: "Send on your behalf?", requestId: "r3", tool: "COMPOSIO_PROXY_EXECUTE", answered: "allow" });
    expect(groupPreview(group([approved]), [bot], [], false)).toBe(`Ada: ${lastLine(bot, [approved], [], false)}`);
    expect(groupPreview(group([approved]), [bot], [], false)).not.toBe("Ada: ");
  });

  it("names the card in Simple mode when a step that went fine follows it", () => {
    const question = card({ title: "Which day should I book?", requestId: "r4", requestType: "question" });
    const step = message({ kind: "activity", from, tool: { name: "Read", ok: true } } as Partial<Message>);
    expect(groupPreview(group([question, step]), [bot], [], false)).toBe("Ada: Which day should I book?");
  });
});

describe("a server notice in the sidebar", () => {
  const from = { botId: "ada", name: "Ada", color: "green" } as Message["from"];
  const group = (messages: Message[]) => ({ id: "g", name: "Room", memberIds: ["ada"], messages }) as unknown as Group;
  // The server keeps the English on the row and sends the code the chat translates by.
  const waitDone = (fields: object = {}) => message({
    text: 'Wait "Build" is done: the file report.pdf exists.',
    textCode: "chat.notice.waitDone.fileExists", textParams: { label: "Build", path: "report.pdf" }, ...fields,
  } as Partial<Message>);

  it("previews a notice in the reader's language, as the chat does", () => {
    setLocale("zh");
    try {
      expect(lastLine(bot, [message({ role: "user", text: "等报告" }), waitDone()], [], true)).toBe("Build：完成。report.pdf 已经在那里了。");
      expect(botPreview(bot, [waitDone()], [], true)).toBe("Build：完成。report.pdf 已经在那里了。");
    } finally {
      setLocale("en");
    }
  });

  it("previews a notice in a room's row in the reader's language too", () => {
    setLocale("pt-br");
    try {
      expect(groupPreview(group([waitDone({ from })]), [bot], [], true)).toBe("Ada: Espera concluída: Build. report.pdf agora existe.");
    } finally {
      setLocale("en");
    }
  });

  it("keeps the stored text in English, for a line without a code, and for a code this build does not know", () => {
    expect(lastLine(bot, [waitDone()], [], true)).toBe('Wait "Build" is done: the file report.pdf exists.');
    setLocale("zh");
    try {
      expect(lastLine(bot, [message({ text: "Plain reply." })], [], true)).toBe("Plain reply.");
      expect(lastLine(bot, [waitDone({ textCode: "chat.notice.notInThisBuild" })], [], true)).toBe('Wait "Build" is done: the file report.pdf exists.');
      expect(groupPreview(group([message({ text: "Done.", from })]), [bot], [], true)).toBe("Ada: Done.");
    } finally {
      setLocale("en");
    }
  });
});
