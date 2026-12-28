import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("window-compare.mjs", import.meta.url));
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "window-compare-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Session {
  late?: number; drawn?: number; scrolledTo?: number; toLongChat?: number; messages?: number; shown?: number; wait?: number; pageWork?: number;
  reply?: { startedMs?: number; ms?: number; live?: boolean; shown?: boolean } | { timedOut: true }; stop?: number; error?: string; reached?: boolean;
}
/** One run of the app: what it felt like at its start, while scrolling and streaming (`late` frames), and on a switch. */
function report({ late = 10, drawn = 1_200, scrolledTo = 0, toLongChat = 60, messages = 1_200, shown = 1_000, wait = 80, pageWork = 900, reply: said = {}, stop = 0, error, reached = true }: Session) {
  const reply = "timedOut" in said ? said : { startedMs: 120, ms: 10_000, live: true, shown: true, ...said };
  const step = { page: { TaskDuration: pageWork }, cpuMs: { Browser: 100, "Utility Node Utility Process": 500 } };
  const moving = { ...step, frames: { count: drawn, over33ms: late, max: late ? 120 : 20 }, height: 30_000 };
  const session = error ? { error } : {
    still: step, scrollUp: { ...moving, top: scrolledTo }, scrollDown: { ...moving, top: 14_000 }, switches: { ...step, switchMs: { away: [20, 22, 21, 24], back: [toLongChat] } },
    reply: { ...step, reply }, replyFrames: { ...moving, reply, mainStalls: { longest: stop } }, memoryMb: { Tab: 400, Browser: 200, "Utility Node Utility Process": 300 },
  };
  return {
    failures: reached ? [] : [{ index: 0 }], sessions: reached ? [session] : [], counts: { slowestApi: [{ url: "/api/limits", ms: wait }] },
    perRun: reached ? [{ lastMessage: messages, mainWindowShown: shown, longestRequest: wait, quitMs: 200 }] : [],
  };
}

let made = 0;
const runs = (...sessions: Session[]) => sessions.map((session) => {
  const file = join(dir, `run-${made++}.json`);
  writeFileSync(file, JSON.stringify(report(session)));
  return file;
}).join(",");
const three = (session: Session) => runs(session, session, session);
const compare = (base: string, head: string) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, "--base", base, "--head", head], { encoding: "utf8" });
  return { status, out: stdout + stderr };
};

describe("the comparison of the app's own window", () => {
  it.each<[string, Session, string]>([
    ["frames come late", { late: 20 }, "WORSE   scroll up: frames over 33 ms"],
    ["a switch takes longer", { toLongChat: 90 }, "WORSE   switch to the long chat"],
    ["the server keeps the opening page waiting", { wait: 840 }, "WORSE   start: longest wait for the server"],
    ["the window appears long after its messages are drawn", { shown: 11_000 }, "WORSE   start: messages show"],
    ["the answer takes longer", { reply: { ms: 25_000 }, late: 0 }, "WORSE   a long reply, ms"],
    ["the bot starts later", { reply: { startedMs: 3_000 } }, "WORSE   a message: until the bot starts"],
    ["the main process stands still", { stop: 400 }, "WORSE   a long reply: longest stop of the main process"],
  ])("fails when %s", (_, head, said) => {
    const { status, out } = compare(three({}), three(head));
    expect(out).toContain(said);
    expect(status).toBe(1);
  });

  it.each<[string, Session, string]>([
    ["the app did not reach its chat", { reached: false }, "the chat was not drawn"],
    ["the reply never ended", { reply: { timedOut: true } }, '"a long reply" did not finish'],
    ["the page shows the reply only when it has ended", { reply: { live: false }, late: 0 }, 'the page showed nothing of "a long reply" while it came'],
    ["the page did not show the whole reply", { reply: { shown: false }, late: 0 }, 'the page did not show "a long reply" to its end'],
    ["a step threw an error", { error: "no scroller" }, "no scroller"],
    ["no frame was drawn", { drawn: 0, late: 0 }, 'no frame was drawn in "scroll up"'],
    ["the wheel did not move the chat", { scrolledTo: 14_000, late: 0 }, "the wheel did not move the chat"],
    ["a number is missing", { wait: Number.NaN }, 'no number for "start: longest wait for the server, ms"'],
  ])("says that a run is broken when %s", (_, broken, said) => {
    const { status, out } = compare(three({}), runs({}, broken, {}));
    expect(out).toContain("BROKEN RUN");
    expect(out).toContain(said);
    expect(status).toBe(2);
  });

  it("calls a run broken that ended without a report", () => {
    const { status, out } = compare(three({}), `${runs({}, {})},${join(dir, "window-head-3.json")}`);
    expect(out).toContain("window-head-3.json: this run ended without a report");
    expect(status).toBe(2);
  });

  it.each<[string, Session[]]>([
    ["nothing changed", [{}, {}, {}]],
    ["one run of three is no worse than the base", [{ late: 40 }, { late: 40 }, {}]],
    ["the difference is less than a tenth", [{ messages: 1_300 }, { messages: 1_300 }, { messages: 1_300 }]],
    ["the difference is less than a person notices", [{ late: 14 }, { late: 14 }, { late: 14 }]],
    ["only processor time doubles", [{ pageWork: 1_800 }, { pageWork: 1_800 }, { pageWork: 1_800 }]],
    ["everything got better", [{ late: 0, toLongChat: 20 }, { late: 0, toLongChat: 20 }, { late: 0, toLongChat: 20 }]],
  ])("passes when %s", (_, head) => {
    const { status, out } = compare(three({}), runs(...head));
    expect(out).toContain("0 worse");
    expect(status).toBe(0);
  });
});
