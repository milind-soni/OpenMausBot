// Which conversations each Store change says it touched. A client that is sent those alone keeps the ones it has for the
// rest, so a change that leaves one out leaves that conversation stale on screen.
import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { addSentChats, type SentConversation } from "./cloud-chat-merge.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { threadsPatched } from "./bot-patch-threads.ts";
import { Store, toWireTask, type StoreChange } from "./store.ts";

const haiku: ModelSelection = { instanceId: "claude", model: "claude-haiku-4-5" };
const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

function world() {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Atlas", section: "Sales" });
  const other = store.createBot({ name: "Beacon", section: "Sales" });
  const project = store.createProject(bot.id, "Launch")!, spare = store.createProject(bot.id, "Later")!;
  const open = bot.threadId;
  const second = store.createTask(bot.id, "Second", false, project.id)!.threadId;
  const third = store.createTask(bot.id, undefined, false)!.threadId;
  const own = store.createTask(bot.id, "Own model", false, project.id, undefined, undefined, haiku)!.threadId;
  store.appendMessage(second, { role: "user", kind: "text", text: "Hello" });
  store.pinTaskCwd(bot.id, second, DATA_DIR);
  store.patchTask(bot.id, third, { surface: "cloud", surfaceSource: "auto" });
  store.setTaskOpenedBy(bot.id, own, { botId: other.id, name: "Beacon", kind: "bot" } as never);
  return { store, bot, other, project, spare, open, second, third, own };
}
type World = ReturnType<typeof world>;

/** One message more than the conversation has here, sent by the computer that keeps a copy of it. */
function sendOne({ store, bot }: World, threadId: string) {
  const held = store.messagesFor(threadId), at = Date.now() + 60_000;
  const rows = [...held, { id: "sent", at, parentId: held.at(-1)?.id ?? null, role: "user", kind: "text", text: "From the computer" }];
  const conversation = { bot: bot.id, threadId, task: { threadId, title: "Sent", createdAt: at - 1 }, rows, leaf: "sent", sent: held.length > 0 } as SentConversation;
  expect(addSentChats(store, DATA_DIR, "/elsewhere/.openmausbot", [conversation], { busy: () => false })).toMatchObject({ accepted: [threadId], messages: 1 });
}

/** What a client shows of each bot's conversations, in the order it gets them. */
const shown = (store: Store) => new Map(store.bots.map((bot) =>
  [bot.id, new Map((bot.tasks ?? []).map((task) => [task.threadId, JSON.stringify(toWireTask(task, bot.modelSelection))]))]));

const NONE = () => [];
/** The change, and the conversations of the first bot it names; "every" for the whole bot. */
const CHANGES: Array<[name: string, run: (w: World) => unknown, named: (w: World) => readonly string[] | "every"]> = [
  ["a new conversation in the background", (w) => w.store.createTask(w.bot.id, "Fourth", false), (w) => [w.store.bot(w.bot.id)!.tasks![0]!.threadId]],
  ["a new conversation, opened", (w) => w.store.createTask(w.bot.id, "Fourth"), (w) => [w.store.bot(w.bot.id)!.threadId]],
  ["a fork", (w) => w.store.forkTask(w.bot.id, w.second, undefined), (w) => [w.store.bot(w.bot.id)!.tasks![0]!.threadId]],
  ["the title from the first message", (w) => w.store.titleTaskFromFirstMessage(w.bot.id, "Plan the week", w.third), (w) => [w.third]],
  ["who opened it", (w) => w.store.setTaskOpenedBy(w.bot.id, w.second, { botId: w.other.id, name: "Beacon", kind: "bot" } as never), (w) => [w.second]],
  ["another conversation opened", (w) => w.store.switchTask(w.bot.id, w.second), (w) => [w.second]],
  ["a conversation's folder let go", (w) => w.store.unpinTaskCwd(w.second), (w) => [w.second]],
  ["one conversation's model", (w) => w.store.switchTaskModel(w.bot.id, w.second, haiku, false, true), (w) => [w.second]],
  ["the bot's model with it", (w) => w.store.switchTaskModel(w.bot.id, w.second, haiku, true, true), () => "every"],
  ["conversations back on the bot's model", (w) => w.store.followBotModel(w.bot.id, [w.own, w.second]), (w) => [w.own]],
  ["automatic destinations cleared", (w) => w.store.clearAutoSurfacePins(w.bot.id, "local" as never), (w) => [w.third]],
  ["one conversation read", (w) => w.store.readThreads(w.bot.id, new Map([[w.second, { lastReadMessageId: "m1" }]])), (w) => [w.second]],
  ["several read", (w) => w.store.readThreads(w.bot.id, new Map([[w.second, {}], [w.third, { lastReadMessageId: "m1" }]])), (w) => [w.second, w.third]],
  ["a project made", (w) => w.store.createProject(w.bot.id, "New"), NONE],
  ["a project renamed", (w) => w.store.patchProject(w.bot.id, w.project.id, { name: "Launch day" }), NONE],
  ["projects reordered", (w) => w.store.reorderProjects(w.bot.id, [w.spare.id, w.project.id]), NONE],
  ["a project deleted", (w) => w.store.deleteProject(w.bot.id, w.project.id), (w) => [w.own, w.second]],
  ["the bot's activity", (w) => w.store.setActivity(w.bot.id, "working"), NONE],
  ["its name", (w) => w.store.patchBot(w.bot.id, { name: "Atlas 2" }), NONE],
  ["its permissions", (w) => w.store.patchBot(w.bot.id, { approvalMode: "auto", alwaysAllow: ["Bash"] }), NONE],
  ["its picture", (w) => w.store.patchBot(w.bot.id, { avatarUrl: "/a.png", avatarCrop: "circle" } as never), NONE],
  ["its instructions", (w) => w.store.setSoul(w.bot.id, "Be brief."), NONE],
  ["its model", (w) => w.store.patchBot(w.bot.id, { modelSelection: haiku }), () => "every"],
  ["its unread mark", (w) => w.store.patchBot(w.bot.id, { unread: true }), (w) => [w.open]],
  ["the open conversation's pin", (w) => w.store.patchBot(w.bot.id, { pinnedMessageId: "m1" }), (w) => [w.open]],
  ["its profile", (w) => w.store.patchBotProfile(w.bot.id, { title: "Lead" }), NONE],
  ["its department", (w) => w.store.setBotsSection([w.bot.id], "Support"), NONE],
  ["a department renamed", (w) => w.store.renameSection("Sales", "Revenue"), NONE],
  ["a department deleted", (w) => w.store.deleteSection("Sales"), NONE],
  ["the Chief of Staff", (w) => w.store.setChiefOfStaff(w.bot.id), NONE],
  ["every conversation's permissions", (w) => w.store.setAllThreadApprovalMode(w.bot.id, "auto"), () => "every"],
  ["newer messages from another computer", (w) => sendOne(w, w.second), (w) => [w.second]],
  ["a conversation from another computer", (w) => sendOne(w, "sent-thread"), () => "every"],
  ["conversations deleted", (w) => w.store.deleteTasks(w.bot.id, [w.second]), () => "every"],
];

describe("the conversations a bot's change names", () => {
  beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });

  it.each(CHANGES)("%s", (_name, run, named) => {
    const w = world(), before = shown(w.store), client = shown(w.store);
    const changes: Array<Extract<StoreChange, { type: "bot" }>> = [];
    const stop = w.store.onChange((change) => {
      if (change.type !== "bot") return;
      changes.push(change);
      const now = shown(w.store).get(change.botId)!, named = change.threadIds ?? (change.threadId ? [change.threadId] : null);
      if (named) for (const threadId of named) client.get(change.botId)!.set(threadId, now.get(threadId)!);
      else client.set(change.botId, now);
    });
    run(w);
    stop();
    expect(changes.filter((change) => change.botId === w.bot.id)).not.toHaveLength(0);

    for (const [botId, now] of shown(w.store)) {
      const was = before.get(botId)!, sent = changes.filter((change) => change.botId === botId);
      const stale = [...now].filter(([threadId, task]) => client.get(botId)!.get(threadId) !== task).map(([threadId]) => threadId);
      expect(stale, "changed after the last change that named it").toEqual([]);
      if (sent.some((change) => change.threadId === undefined && change.threadIds === undefined)) continue;
      const kept = [...now.keys()].filter((threadId) => was.has(threadId));
      expect(kept, "gone, or moved, and not sent whole").toEqual([...was.keys()]);
      expect([...now.keys()], "a new one anywhere but first").toEqual([...[...now.keys()].filter((threadId) => !was.has(threadId)), ...kept]);
    }

    const own = changes.filter((change) => change.botId === w.bot.id), expected = named(w);
    if (expected === "every") expect(own.some((change) => change.threadId === undefined && change.threadIds === undefined)).toBe(true);
    else expect([...new Set(own.flatMap((change) => change.threadIds ?? (change.threadId ? [change.threadId] : ["every"])))].sort()).toEqual([...expected].sort());
  });

  it("a patch names the open conversation and the one its unread mark is on, once each, and none when any may differ", () => {
    const open = { threadId: "open" }, unread = { threadId: "unread" };
    expect(threadsPatched({ name: "Atlas" }, open, undefined)).toEqual([]);
    expect(threadsPatched({ rewound: true }, open, unread)).toEqual(["open", "unread"]);
    expect(threadsPatched({ rewound: true }, open, open)).toEqual(["open"]);
    expect(threadsPatched({ rewound: true }, open, undefined, ["merged", "open"])).toEqual(["open", "merged"]);
    expect(threadsPatched({ modelSelection: sonnet, name: "Atlas" }, open, undefined, ["merged"])).toBeUndefined();
    expect(threadsPatched({ mainThreadChoice: "t" } as never, open, undefined)).toBeUndefined();
  });
});
