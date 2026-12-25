import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { lineText, lineWidth } from "../terminal/style.ts";
import { person } from "../testing/headless-workspace.ts";
import { EXIT } from "./args.ts";
import type { HeadlessClient } from "./client.ts";
import { answerLines, jobLines, teammates, type Answer, type Watched } from "./job-watch.ts";
import { fitTeams } from "./status-watch.ts";
import { teamLines, type Team } from "./views.ts";
import { Workspace } from "./workspace.ts";

type Rec = Record<string, any>;

const node = (id: string, extra: Rec = {}): Rec => ({ id, botId: id, botName: id, threadId: `${id}-1`, status: "running", depth: 0, startedAt: 4_000, ...extra });
const text = (lines: ReturnType<typeof jobLines>) => lines.map((line) => lineText(line).trimEnd()).join("\n");
const watched = (extra: Partial<Watched> = {}): Watched => ({ targetId: "lead", name: "Lead", threadId: "t", startedAt: 1_000, reconnecting: false, nodes: [], waiting: undefined, ...extra });

describe("a job while it runs", () => {
  const work = new Workspace({} as HeadlessClient);
  const live = (said: Rec) => work.turns.note({ eventId: "e", provider: "claude", createdAt: "", ...said } as unknown as RuntimeEvent);

  it("has a row for each bot at work, who asked whom, and the end of the reply", () => {
    live({ threadId: "Scout-1", type: "turn.progress", activity: "fetch", target: "acme.example" });
    live({ threadId: "t", type: "content.delta", streamKind: "assistant_text", itemId: "r", delta: "So far:\n\n- Acme\n- Birch" });
    const nodes = [node("Scout"), node("Nib", { parentId: "Scout", depth: 1, status: "needs_input", question: "Which\nregion?" }), node("Juno", { status: "completed", finishedAt: 16_000 })];
    expect(text(jobLines(watched({ nodes }), work, { columns: 70, rows: 24, now: 64_000, tick: 0 }))).toMatchInlineSnapshot(`
      " ▐••▌ Lead     Writing a reply                                 1m 03s
         ▐••▌ Scout  Reading acme.example                            1m 00s
           ▐••▌ Nib  Asks: Which region?                             1m 00s
         ▐••▌ Juno   Done                                               12s

            So far:

            • Acme
            • Birch"
    `);
  });

  it("stays inside a narrow window and a short one", () => {
    const nodes = Array.from({ length: 20 }, (_, at) => node(`A teammate with a long name ${at}`));
    for (const columns of [24, 40, 120]) for (const line of jobLines(watched({ nodes }), work, { columns, rows: 14, now: 1, tick: 0 })) expect(lineWidth(line)).toBeLessThan(columns);
    expect(jobLines(watched({ nodes: [] }), work, { columns: 80, rows: 5, now: 1, tick: 0 })).toHaveLength(1);
  });

  it("keeps the ones still at work when there are too many to list", () => {
    const nodes = [...Array.from({ length: 9 }, (_, at) => node(`done${at}`, { status: "completed" })), node("late")];
    const listed = teammates(nodes).map((one) => one.id);
    expect(listed).toHaveLength(8);
    expect(listed.at(-1)).toBe("late");
  });
});

describe("how a job ended", () => {
  const answer = (extra: Partial<Answer>): Answer => ({ exitCode: EXIT.done, reason: "done", reply: null, speaker: { name: "Lead", colour: 0 }, files: [], asks: [], notes: [], spent: 64_000,
    threadId: "9725008f-ab8c-481c-92ce-f9679b01aeb0", waitAgain: "openmausbot wait --thread 9725008f", ...extra });
  const { terminal } = person(80);
  const said = (extra: Partial<Answer>) => text(answerLines(answer(extra), terminal));

  it("says in one line how it went, and what to do next", () => {
    expect(said({ reply: "Acme is **cheapest**.", notes: ["Exported to out"] })).toMatchInlineSnapshot(`
      " ▐••▌ Acme is cheapest.

       ✓ Done in 1m 04s
         Reply with openmausbot run --thread 9725008f "…"
       · Exported to out"
    `);
    expect(said({ exitCode: EXIT.timeout })).toMatchInlineSnapshot(`
      " · Still working after 1m 04s. It keeps running.
         openmausbot wait --thread 9725008f"
    `);
    expect(said({ exitCode: EXIT.failed, reason: "Lead ran out of credit" })).toMatchInlineSnapshot(`
      " ✗ Lead ran out of credit
         openmausbot messages --thread 9725008f shows what happened"
    `);
  });
});

describe("the bots in a window too short for all of them", () => {
  const bot = (name: string, state: "idle" | "working") => ({ id: name, name, role: "", colour: 0, state, computer: "auto", chats: [], at: null });
  const teams: Team[] = [{ title: "Growth", bots: [bot("Scout", "working"), ...Array.from({ length: 12 }, (_, at) => bot(`Idle ${at}`, "idle"))] }];
  const draw = (some: readonly Team[]) => teamLines(some, { columns: 60, now: 0 });

  it("keeps the busy ones and says that there are more", () => {
    expect(text(fitTeams(teams, 6, draw))).toBe(" Growth\n ▐••▌ Scout  working\n The rest does not fit in this window.");
    expect(fitTeams(teams, 30, draw)).toHaveLength(14);
  });
});
