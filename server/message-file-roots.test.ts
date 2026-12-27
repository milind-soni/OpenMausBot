import { describe, expect, it } from "vitest";

import { botFileRoots, messageFileRoots } from "./message-file.ts";
import { createThreadBotIndex } from "./thread-bot-index.ts";
import { taskIn } from "./thread-lookup.ts";

interface Task { threadId: string; cwd?: string | null }
interface Bot { id: string; threadId: string; cwd?: string; tasks?: Task[] }

const ATTACHMENTS = "/data/attachments";
const workspace = (id: string) => `/data/workspaces/${id}`;

/** Asks for the owner of every thread among all bots, one thread at a time. */
function rootsByLookup(bots: Bot[], bot: Bot, owners = createThreadBotIndex<Bot>()): string[] {
  return [...new Set([bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)].flatMap((threadId) => {
    const owner = owners.find(bots, threadId)!;
    return messageFileRoots({ senderWorkspace: workspace(bot.id), attachments: ATTACHMENTS, pinnedCwd: taskIn(owner.tasks, threadId)?.cwd, configuredCwd: owner.cwd })
      .filter((root) => root !== ATTACHMENTS);
  }))];
}

function sequence(seed: number) {
  let state = seed;
  return (below: number) => { state = (state * 1_664_525 + 1_013_904_223) >>> 0; return state % below; };
}

describe("a bot's folders", () => {
  it("are the ones a lookup per thread finds, in the same order", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = sequence(seed), folder = () => [undefined, null, "/work/a", "/work/b", "/work/c", ATTACHMENTS, workspace("b0")][next(7)];
      let made = 0;
      const bots = Array.from({ length: 1 + next(5) }, (_, at): Bot => {
        const tasks = Array.from({ length: next(12) }, (): Task => { const cwd = folder(); return { threadId: `t${made++}`, ...(cwd === undefined ? {} : { cwd }) }; });
        const cwd = folder();
        return { id: `b${at}`, threadId: tasks.length && next(4) ? tasks[next(tasks.length)]!.threadId : `t${made++}`, ...(cwd ? { cwd } : {}), ...(next(8) ? { tasks } : {}) };
      });
      for (const bot of bots) expect(botFileRoots(bot, { senderWorkspace: workspace(bot.id), attachments: ATTACHMENTS }), `seed ${seed}`).toEqual(rootsByLookup(bots, bot));
    }
  });

  it("are read in a number of steps that grows with the bot's threads, not with their square", () => {
    let reads = 0;
    const bot = (id: string, threads: number): Bot => {
      const tasks = Array.from({ length: threads }, (_, at) => ({ get threadId() { reads += 1; return `${id}-${at}`; }, cwd: `/work/${at % 3}` }));
      return { id, threadId: `${id}-0`, tasks };
    };
    const cost = (threads: number) => {
      const bots = Array.from({ length: 10 }, (_, at) => bot(`b${at}`, threads));
      reads = 0;
      for (const each of bots) botFileRoots(each, { senderWorkspace: workspace(each.id), attachments: ATTACHMENTS });
      return reads;
    };
    expect(cost(400)).toBeLessThanOrEqual(4 * cost(100) + 10);
  });
});
