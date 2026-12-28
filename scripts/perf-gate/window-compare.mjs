#!/usr/bin/env node
// Compares two sets of runs of the app's own window (bench-launch.mjs --session). Exit 1 when something a person waits for or
// sees got worse: every run of the change is worse than every run of the base, and the median by more than a tenth and by more
// than a person notices. Exit 2 when a run is broken.
//   node window-compare.mjs --base a1.json,a2.json,a3.json --head b1.json,b2.json,b3.json
import { existsSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const list = (name) => { const at = argv.indexOf(`--${name}`); return at < 0 ? [] : argv[at + 1].split(",").filter(Boolean); };

const STEPS = { still: "10 s at rest", scrollUp: "scroll up", scrollDown: "scroll down", switches: "switch chats", reply: "a long reply", replyFrames: "a long reply, by frame" };
const DRAWN = ["scrollUp", "scrollDown", "replyFrames"], REPLIES = ["reply", "replyFrames"];
const SERVER = "Utility Node Utility Process";

/** What a person waits for or sees, with the smallest difference that counts. */
const FELT = [
  ["start: messages show, ms", 50, ({ start }) => Math.max(start.lastMessage ?? NaN, start.mainWindowShown ?? NaN)],
  ["start: longest wait for the server, ms", 50, ({ start }) => start.longestRequest],
  ["quit, ms", 100, ({ start }) => start.quitMs],
  ["switch to a short chat, ms", 10, ({ session }) => median(session.switches.switchMs.away)],
  ["switch to the long chat, ms", 10, ({ session }) => median(session.switches.switchMs.back)],
  ...DRAWN.flatMap((step) => [
    [`${STEPS[step]}: frames over 33 ms`, 5, ({ session }) => session[step].frames.over33ms],
    [`${STEPS[step]}: longest frame, ms`, 35, ({ session }) => session[step].frames.max],
  ]),
  ["a message: until the bot starts, ms", 100, ({ session }) => median([session.reply.reply.startedMs, session.replyFrames.reply.startedMs])],
  ["a long reply, ms", 500, ({ session }) => session.replyFrames.reply.ms],
  ["a long reply: longest stop of the main process, ms", 100, ({ session }) => session.replyFrames.mainStalls.longest],
];
/** Processor time and memory say where to look. They do not decide: a computer with little to do gives a process slower cores. */
const PRINTED = [
  ["scroll up: length of the chat at its top, px", ({ session }) => session.scrollUp.height],
  ...Object.entries(STEPS).flatMap(([step, name]) => [
    [`${name}: work of the page, ms`, ({ session }) => session[step].page.TaskDuration],
    [`${name}: processor time of the server, ms`, ({ session }) => session[step].cpuMs[SERVER] ?? 0],
    [`${name}: processor time of the main process, ms`, ({ session }) => session[step].cpuMs.Browser],
  ]),
  ...Object.entries({ page: "Tab", server: SERVER, "main process": "Browser" }).map(([name, kind]) => [`at the end: memory of the ${name}, MB`, ({ session }) => session.memoryMb[kind]]),
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function read(files) {
  const problems = files.length ? files.filter((file) => !existsSync(file)).map((file) => `${file}: this run ended without a report`) : ["no runs given"];
  const runs = files.filter((file) => existsSync(file)).flatMap((file) => {
    const { sessions = [], perRun = [], failures = [], counts } = JSON.parse(readFileSync(file, "utf8"));
    if (!sessions.length || failures.length) problems.push(`${file}: the chat was not drawn, or the page did not come to rest within a minute`);
    for (const session of sessions) {
      if (session.error) problems.push(`${file}: ${session.error}`);
      if (!session.memoryMb) problems.push(`${file}: the session did not reach its end`);
      for (const step of Object.keys(STEPS)) if (!session[step] || session[step].reply?.timedOut) problems.push(`${file}: "${STEPS[step]}" did not finish`);
      for (const step of REPLIES) {
        if (session[step]?.reply.live === false) problems.push(`${file}: the page showed nothing of "${STEPS[step]}" while it came`);
        if (session[step]?.reply.shown === false) problems.push(`${file}: the page did not show "${STEPS[step]}" to its end`);
      }
      for (const step of DRAWN) if (session[step]?.frames.count === 0) problems.push(`${file}: no frame was drawn in "${STEPS[step]}"`);
      if (session.scrollUp?.top >= session.scrollDown?.top) problems.push(`${file}: the wheel did not move the chat`);
    }
    return sessions.map((session, index) => ({ session, start: perRun[index], slowest: counts?.slowestApi?.[0]?.url }));
  });
  if (!problems.length) for (const [name, , pick] of FELT) if (!runs.every((run) => Number.isFinite(pick(run)))) problems.push(`no number for "${name}"`);
  if (problems.length) {
    console.error(`BROKEN RUN\n${problems.join("\n")}`);
    process.exit(2);
  }
  return runs;
}

const base = read(list("base")), head = read(list("head"));
const show = (values) => `${Math.round(median(values))} [${Math.round(Math.min(...values))}-${Math.round(Math.max(...values))}]`.padStart(20);
const line = (verdict, name, from, to) => console.log(`${verdict.padEnd(7)} ${name.padEnd(56)}${show(from)}  -> ${show(to)}`);
const count = { WORSE: 0, better: 0, same: 0 };
for (const [name, floor, pick] of FELT) {
  const from = base.map(pick), to = head.map(pick), change = median(to) - median(from);
  const apart = Math.min(...to) > Math.max(...from) ? "WORSE" : Math.max(...to) < Math.min(...from) ? "better" : "same";
  const verdict = Math.abs(change) > Math.max(floor, median(from) * 0.1) ? apart : "same";
  count[verdict] += 1;
  line(verdict, name, from, to);
}
const slowest = (runs) => [...new Set(runs.map((run) => run.slowest))].join(", ");
console.log(`        the longest wait at the start was for ${slowest(base)} -> ${slowest(head)}`);
for (const [name, pick] of PRINTED) line("", name, base.map(pick), head.map(pick));
console.log(`the app's window: ${count.same} same, ${count.better} better, ${count.WORSE} worse`);
process.exit(count.WORSE ? 1 : 0);
