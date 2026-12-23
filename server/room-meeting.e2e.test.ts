// A room meeting on a real server with the fake Claude CLI. In `hang` mode a turn finishes only while the gate file
// exists, so a turn can be held open to call its tools. One-off text calls answer from the routes file by a marker.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { MeetingCutOff } from "../shared/meeting-cut-off.ts";
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { agentsMcp } from "./drivers/agents-mcp.ts";
import { DIRECTOR_READY } from "./meeting-brain.ts";
import { DIRECTOR_MARKER } from "./meeting-director.ts";
import { MEETING_REFUSAL } from "./meeting-fence.ts";
import { waitForExit } from "./testing/cleanup.ts";

type Message = { id: string; role: string; kind: string; text?: string; sender?: { name?: string }; tool?: { name?: string }; from?: { botId: string; name: string }; meetingBlockers?: import("../shared/wire.ts").MeetingBlockersView };
type Dump = { argv?: string[]; prompt?: unknown; mcpConfig?: { mcpServers?: { agents?: { env?: Record<string, string> } } } };
type RpcResult = { result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string }> } };
type Room = { id: string; activeTaskId?: string; tasks?: Array<{ threadId: string; title: string; working?: boolean }> };
type Meeting = { id: string; threadId: string };

const FACILITATOR = "You are the silent facilitator";
const ROUTE_MARKER = "You decide who answers the newest line in a live voice meeting";
const POLL = { timeout: 30_000, interval: 100 };
const CLIENT = "e2e-window-0001";
const botText = (message: Message) => message.role === "bot" && message.kind === "text";
const recapAsks = (lines: Message[]) => lines.filter((message) => message.role === "user" && message.sender?.name === "Meeting");
const endLines = (lines: Message[]) => lines.filter((message) => message.kind === "activity" && /^Meeting ended · \d+ min$/.test(message.tool?.name ?? ""));
const cards = (lines: Message[]) => lines.filter((message) => message.kind === "widget");

async function meetingFixture(scripted = false, directed = false, codexReply?: string) {
  const dir = mkdtempSync(join(tmpdir(), "omb-room-meeting-"));
  const gate = join(dir, "finish.gate");
  const routes = join(dir, "routes.json");
  const textLog = join(dir, "text.jsonl");
  const codexLog = join(dir, "codex.jsonl");
  writeFileSync(gate, "finish");
  const script = join(dir, "room-plan.json");
  const directorScript = join(dir, "director.json");
  const direct = (lines: Record<string, string>) => writeFileSync(directorScript, JSON.stringify({ system: DIRECTOR_MARKER, routes: { [DIRECTOR_READY]: "{\"pass\":true}", ...lines } }));
  if (directed) direct({});
  const env = {
    ...(scripted ? { FAKE_CLAUDE_ROOM_PLAN: script } : {}), FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_FINISH_GATE: gate, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_LOG: textLog,
    ...(directed ? { FAKE_CLAUDE_TEXT_SESSION: directorScript } : {}),
    ...(codexReply ? { FAKE_CODEX_TEXT_LOG: codexLog, FAKE_CODEX_TEXT_REPLY: codexReply, FAKE_CODEX_LUNA: "1", FAKE_CODEX_EFFORTS: "1" } : {}),
  };
  const fixture = await launchVerificationServer({ ...process.env, ...env }, undefined, undefined, undefined, undefined, undefined, codexReply ? ["codex"] : []);
  const { url, dataDir, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const answer = await call(method, path, body);
    expect(answer.status < 300, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBe(true);
    return answer.body;
  };
  const dump = (): Dump | undefined => { try { return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as Dump; } catch { return undefined; } };
  const prompt = () => JSON.stringify(dump()?.prompt ?? "");
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as Message[];
  const room = async (id: string) => ((await api("GET", "/api/bots?messages=0")).groups as Room[]).find((group) => group.id === id)!;
  const working = async (roomId: string, threadId: string) => Boolean((await room(roomId)).tasks?.find((task) => task.threadId === threadId)?.working);
  const idle = async (roomId: string, threadId: string) => !(await working(roomId, threadId));
  /** The threads with this title in the bots' own chats, where a meeting's work runs. */
  const work = async (title: string) => ((await api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; tasks?: Array<{ threadId: string; title: string; busy?: boolean }> }>)
    .flatMap((bot) => (bot.tasks ?? []).filter((task) => task.title === title).map((task) => ({ ...task, botId: bot.id })));
  const workIdle = async (threadId: string) => !((await api("GET", "/api/bots?messages=0")).bots as Array<{ tasks?: Array<{ threadId: string; busy?: boolean }> }>).some((bot) => bot.tasks?.some((task) => task.threadId === threadId && task.busy));
  let sends = 0;
  const sendId = () => `e2e-meeting-line-${String(++sends).padStart(4, "0")}`;
  let starts = 0;

  const team = async (names: string[]) => {
    const bots: Record<string, { id: string; activeTaskId: string }> = {};
    for (const name of names) bots[name] = (await control("new-bot", "--name", name)).bot;
    const channel = (await control("new-channel", "--name", "Launch", "--members", names.map((name) => bots[name]!.id).join(","))).channel as Room;
    return { bots, channel };
  };
  const startMeeting = async (roomId: string) => {
    const started = await call("POST", `/api/groups/${roomId}/meetings`, { sendId: `e2e-meeting-start-${String(++starts).padStart(4, "0")}`, title: "Meeting · 18 Dec", client: CLIENT });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    return started.body as { meeting: Meeting; task: { threadId: string; title: string } };
  };
  const endMeeting = (roomId: string, meeting: Meeting) => api("POST", `/api/groups/${roomId}/meetings/${meeting.id}/end`, { client: CLIENT });
  /** Without a meeting id it is an ordinary line in that thread. */
  const post = (roomId: string, meeting: Pick<Meeting, "threadId"> & Partial<Meeting>, text: string, cutOff?: MeetingCutOff) =>
    call("POST", `/api/groups/${roomId}/messages`, { text, threadId: meeting.threadId, meetingId: meeting.id, sendId: sendId(), cutOff });
  /** Says one line in the meeting and returns the names of the bots that answered it, once the thread is idle. */
  const say = async (roomId: string, meeting: Meeting, text: string, cutOff?: MeetingCutOff) => {
    const before = new Set((await messages(meeting.threadId)).map((message) => message.id));
    const posted = await post(roomId, meeting, text, cutOff);
    expect(posted.status, JSON.stringify(posted.body)).toBeLessThan(300);
    const replies = async () => (await messages(meeting.threadId)).filter(message => !before.has(message.id) && botText(message));
    await expect.poll(async () => (await replies()).length > 0 && await idle(roomId, meeting.threadId), POLL).toBe(true);
    return (await replies()).map(message => message.from!.name);
  };
  /** Holds the turn `line` starts open and returns its agents MCP; the turn finishes once `release` is called. */
  const holdTurn = async (roomId: string, meeting: Parameters<typeof post>[1], line: string) => {
    rmSync(gate);
    expect((await post(roomId, meeting, line)).status).toBeLessThan(300);
    await expect.poll(() => prompt().includes(line) && dump()?.mcpConfig?.mcpServers?.agents?.env?.OMB_ROOM_MEETING, POLL).toBe("1");
    const rpc = agentsMcp(dump()!.mcpConfig!.mcpServers!.agents!.env!);
    let nextId = 0;
    const mcp = async (method: string, params: Record<string, unknown>) => await rpc({ jsonrpc: "2.0", id: ++nextId, method, params }) as RpcResult;
    const tool = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });
    const release = async () => {
      writeFileSync(gate, "finish");
      await expect.poll(() => idle(roomId, meeting.threadId), POLL).toBe(true);
    };
    return { mcp, tool, release };
  };
  const take = async (tool: (name: string, args: Record<string, unknown>) => Promise<RpcResult>, title: string, details: string) => {
    const took = await tool("meeting_work", { action: "take", title, details });
    expect(took.result?.isError, JSON.stringify(took)).toBeFalsy();
  };
  /** Kills the server without warning, runs `change` while it is down, and starts it again on the same data folder. */
  const restart = async (change?: () => void) => {
    await waitForExit(server ?? fixture.child, { signal: "SIGKILL" });
    change?.();
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: verificationServerEnvironment(env, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 45_000 }).toBe(true);
  };
  const close = async () => {
    if (!existsSync(gate)) writeFileSync(gate, "finish");
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dataDir, call, api, dump, prompt, messages, room, working, idle, work, workIdle, team, startMeeting, endMeeting, post, say, holdTurn, take, restart, close, sendId,
    script: (plan: unknown) => writeFileSync(script, JSON.stringify(plan)),
    direct,
    codexCalls: () => (existsSync(codexLog) ? readFileSync(codexLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { prompt: string; argv: string[] }) : []).filter(entry => entry.prompt.includes(DIRECTOR_MARKER)),
    /** Every prompt the director was sent, oldest first, with the process that took it. */
    directed: () => (existsSync(textLog) ? readFileSync(textLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid?: number; system?: string; prompt: string; model?: string; effort?: string }) : []).filter((entry) => entry.system?.includes(DIRECTOR_MARKER)),
    gate: { open: () => rmSync(gate), close: () => writeFileSync(gate, "finish") },
    facilitate: (turns: unknown[]) => writeFileSync(routes, JSON.stringify({ [FACILITATOR]: JSON.stringify({ turns }) })),
    facilitatorCalls: () => existsSync(textLog) ? readFileSync(textLog, "utf8").split("\n").filter(line => line.includes(FACILITATOR)) : [],
    route: (reply: string) => writeFileSync(routes, JSON.stringify({ [ROUTE_MARKER]: reply })),
    routeCalls: () => existsSync(textLog) ? readFileSync(textLog, "utf8").split("\n").filter((line) => line.includes(ROUTE_MARKER)).length : 0,
  };
}

describe.skipIf(process.platform === "win32")("a room meeting", () => {
  it.each(["direct", "inferred"])("dispatches three jobs and one acknowledgement in spoken order with %s owners", async mode => {
    const f = await meetingFixture(true);
    try {
      const names = ["Drew", "Maya", "Theo", "Ravi"];
      const { bots, channel } = await f.team(names);
      const { meeting } = await f.startMeeting(channel.id);
      const tasks = ["research recent design projects", "research common workflows we can build", "compare the top sales tools"];
      const line = mode === "direct"
        ? `Okay I want a maya you should ${tasks[0]} Theo ${tasks[1]} ravi you should ${tasks[2]} and Drew you should do nothing and yeah go guys do the required things`
        : `For the launch, the one responsible for design could ${tasks[0]} and then let's have backend ${tasks[1]} and with all that done the sales person could ${tasks[2]} while Drew sits this out`;
      f.facilitate([[2, tasks[0]], [3, tasks[1]], [4, tasks[2]], [1, null]]);
      f.script({
        [bots.Drew!.id]: { turns: [{
          expectContextIncludes: ["You were asked to do nothing"],
          steps: [{ tool: "meeting_work", arguments: { action: "take", title: "Unexpected" }, expectError: true }],
          reply: "No action for me.",
        }] },
        ...Object.fromEntries(names.slice(1).map((name, i) => [bots[name]!.id, { turns: [
          { expectContextIncludes: [JSON.stringify(JSON.stringify([tasks[i]])).slice(1, -1)],
            steps: [{ tool: "meeting_work", arguments: { action: "take", title: tasks[i], details: tasks[i] } }], reply: "Saved by " + name },
          { reply: "Started by " + name },
        ] }])),
      });
      expect(await f.say(channel.id, meeting, "Hi")).toEqual(["Drew"]);
      expect(await f.say(channel.id, meeting, line)).toEqual(["Maya", "Theo", "Ravi", "Drew"]);
      expect(f.facilitatorCalls()).toHaveLength(mode === "direct" ? 0 : 1);
      if (mode === "inferred") expect(f.facilitatorCalls()[0]).toContain("while Drew sits this out");
      const ended = await f.endMeeting(channel.id, meeting);
      expect(ended.summary.items).toBe(3);
      const saved = JSON.parse(readFileSync(join(f.dataDir, "room-meetings.json"), "utf8")).meetings[0];
      expect(saved.items.map((item: { details: string }) => item.details)).toEqual(tasks);
      expect(new Set(saved.items.map((item: { threadId: string }) => item.threadId)).size).toBe(3);
      for (const [i, item] of saved.items.entries()) {
        const owner = names[i + 1]!;
        expect(item.botId).toBe(bots[owner]!.id);
        await expect.poll(async () => (await f.messages(item.threadId)).filter(botText).map(m => m.text), POLL).toEqual(["Started by " + owner]);
      }
    } finally {
      await f.close();
    }
  }, 90_000);

  it("asks for the split when the facilitator returns only the person sitting out", async () => {
    const f = await meetingFixture();
    try {
      const { channel } = await f.team(["Drew", "Maya", "Theo", "Ravi"]);
      const { meeting } = await f.startMeeting(channel.id);
      f.facilitate([[1, null]]);
      await f.say(channel.id, meeting, "Let's put Maya on layouts Theo on APIs Ravi on sales and Drew you should do nothing");
      expect(f.facilitatorCalls()).toHaveLength(1);
      expect((await f.messages(meeting.threadId)).filter(botText).map(m => m.text)).toEqual(["I couldn’t tell who should do what. Please say each name with its task."]);
      expect((await f.endMeeting(channel.id, meeting)).summary.items).toBe(0);
    } finally {
      await f.close();
    }
  }, 60_000);

  it.each(["clear", "misheard"])("acknowledges greetings and dispatches four separate jobs with %s names", async (recognition) => {
    const f = await meetingFixture(true);
    try {
      const names = ["Maya", "Theo", "Ravi", "Drew"];
      const { bots, channel } = await f.team(names);
      const { meeting } = await f.startMeeting(channel.id);
      const tasks = ["list five", "study AI", recognition === "clear" ? "find venues" : "finding event venues near town", "research ticket prices"];
      f.script(Object.fromEntries(names.map((name, i) => [bots[name]!.id, { turns: [
        { expectContextIncludes: ["The host assigned you only these parts", tasks[i]],
          steps: [{ tool: "meeting_work", arguments: { action: "take", title: tasks[i], details: tasks[i] } }], reply: "Saved by " + name },
        { reply: "Started by " + name },
      ] }])));
      expect(await f.say(channel.id, meeting, "Hi guys")).toEqual(["Maya"]);
      expect((await f.messages(meeting.threadId)).filter(botText).at(-1)?.text).toBe("Hi! We're listening.");
      const first = "Okay I want Maya to list fiveI want Theo to study AI ";
      if (recognition === "clear") {
        const line = first + "I want Ravi to find venues and Drew I want you to research ticket prices";
        expect(await f.say(channel.id, meeting, line)).toEqual(names);
      } else {
        const line = first + "want On finding event venues near town I want you to research ticket prices";
        expect(await f.say(channel.id, meeting, line)).toEqual(["Maya", "Theo", "Maya"]);
        const lines = await f.messages(meeting.threadId);
        expect(lines.filter(botText).at(-1)?.text).toBe("Did you mean Ravi for “event venues near town”, Drew for “ticket prices”?");
        expect(lines.filter(m => m.tool?.name?.includes(" took: "))).toHaveLength(2);
        expect(await f.say(channel.id, meeting, "Yes")).toEqual(["Ravi", "Drew"]);
      }
      expect(f.routeCalls()).toBe(0);
      const ended = await f.endMeeting(channel.id, meeting);
      expect(ended.summary.items).toBe(4);
      const saved = JSON.parse(readFileSync(join(f.dataDir, "room-meetings.json"), "utf8")).meetings[0];
      expect(saved.items.map((item: { title: string }) => item.title)).toEqual(tasks);
      for (const [i, item] of saved.items.entries()) {
        expect(item.botId).toBe(bots[names[i]!]!.id);
        await expect.poll(async () => (await f.messages(item.threadId)).filter(botText).map(m => m.text), POLL).toEqual(["Started by " + names[i]]);
      }
    } finally {
      await f.close();
    }
  }, 90_000);

  it("gives all four assignees a turn and blocks work on a stand-down", async () => {
    const f = await meetingFixture();
    try {
      const names = ["Maya", "Theo", "Ravi", "Drew"];
      const { channel } = await f.team(names);
      const { meeting } = await f.startMeeting(channel.id);
      const line = "I want that Maya should collect examples and I want Theo to check " +
        "the launch report including the revised numbers ".repeat(4) +
        "and Ravi I want you to review the plan and Drew please draft a summary";
      expect(await f.say(channel.id, meeting, line)).toEqual(names);
      expect(f.routeCalls()).toBe(0);
      expect(f.prompt()).toContain("one direct sentence");
      const held = await f.holdTurn(channel.id, meeting, "Drew I want you to okay you should do nothing");
      expect(f.prompt()).toContain("No action for me.");
      const denied = await held.tool("meeting_work", { action: "take", title: "Unexpected work" });
      expect(denied.result?.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("asked to do nothing");
      await held.release();
      const next = await f.holdTurn(channel.id, meeting, "Drew please check the invoice");
      await f.take(next.tool, "Check invoice", "Check the total");
      await next.release();
    } finally {
      await f.close();
    }
  }, 90_000);

  it("routes spoken lines, saves work without starting it, and starts it with a record when the meeting ends", async () => {
    const f = await meetingFixture();
    try {
      const { bots, channel } = await f.team(["Maya", "Theo", "Ravi"]);
      await f.api("PATCH", `/api/groups/${channel.id}`, { defaultResponder: { kind: "member", botId: bots.Maya!.id } });

      const started = await f.startMeeting(channel.id);
      const meeting = started.meeting;
      expect(started.task).toMatchObject({ threadId: meeting.threadId, title: "Meeting · 18 Dec" });
      expect(meeting.threadId).not.toBe(channel.activeTaskId);
      const say = (text: string) => f.say(channel.id, meeting, text);

      expect(await say("Theo, is the footer fixed?")).toEqual(["Theo"]);
      expect(f.routeCalls()).toBe(0);
      expect(f.prompt()).toContain("(This is a live voice meeting.");

      f.route('{"answer":[3]}');
      expect(await say("What's blocking the usage report?")).toEqual(["Ravi"]);
      expect(f.routeCalls()).toBe(1);

      f.route("I would ask Theo.");
      expect(await say("And when is that done?")).toEqual(["Ravi"]);
      expect(f.routeCalls()).toBe(2);

      expect(await say("So are there any pending")).toEqual(["Maya", "Theo", "Ravi"]);
      expect(await say("Okay, tell me one by one where you are.")).toEqual(["Maya", "Theo", "Ravi"]);
      expect(f.routeCalls()).toBe(2);

      const wrongThread = await f.call("POST", `/api/groups/${channel.id}/messages`, { text: "Theo?", threadId: channel.activeTaskId, meetingId: meeting.id, sendId: f.sendId() });
      expect(wrongThread).toMatchObject({ status: 409, body: { code: "meeting_thread" } });

      const held = await f.holdTurn(channel.id, meeting, "Theo, please fix the footer after the meeting.");
      expect((await held.mcp("tools/list", {})).result?.tools?.some((tool) => tool.name === "meeting_work")).toBe(true);
      const took = await held.tool("meeting_work", { action: "take", title: "Fix the footer", details: "It overlaps the signup button on Safari." });
      expect(took.result?.isError, JSON.stringify(took)).toBeFalsy();
      expect(took.result?.content?.[0]?.text).toContain("starts in its own thread when the meeting ends");
      const posted = await held.tool("post_to_room", { group_id: channel.id, message: "Starting the footer now." });
      expect(posted.result?.isError, JSON.stringify(posted)).toBe(true);
      expect(JSON.stringify(posted)).toContain(MEETING_REFUSAL.slice(0, 40));
      expect((await f.room(channel.id)).tasks?.some((task) => task.title === "Fix the footer")).toBe(false);
      // A bot with Full access works at the Ask level here: the change goes in under the conversation's level.
      await f.api("PATCH", `/api/bots/${bots.Theo!.id}`, { approvalMode: "full" });
      const fact = await held.tool("propose_team_memory", { action: "save", kind: "term", name: "Footer", detail: "The bar at the bottom of the site." });
      expect(fact.result?.isError, JSON.stringify(fact)).toBeFalsy();
      await expect.poll(async () => (await f.api("GET", "/api/decisions")).decisions.find(
        (row: { tool?: string; threadId?: string }) => row.tool === "propose_team_memory" && row.threadId === meeting.threadId,
      ), POLL).toMatchObject({ threadId: meeting.threadId, source: "level" });
      await held.release();
      expect((await f.messages(meeting.threadId)).some((message) => message.kind === "activity" && message.tool?.name === "Theo took: Fix the footer")).toBe(true);
      const last = { text: "Theo, thanks for that.", threadId: meeting.threadId, meetingId: meeting.id, sendId: f.sendId() };
      const heard = await f.call("POST", `/api/groups/${channel.id}/messages`, last);
      expect(heard.status).toBeLessThan(300);
      await expect.poll(() => f.idle(channel.id, meeting.threadId), POLL).toBe(true);

      expect(await f.endMeeting(channel.id, meeting)).toMatchObject({ meeting: { state: "ended" } });
      const late = await f.post(channel.id, meeting, "One more thing.");
      expect(late).toMatchObject({ status: 409, body: { code: "meeting_over" } });
      // The answer to that line was lost: sending it again still gives its receipt.
      const again = await f.call("POST", `/api/groups/${channel.id}/messages`, last);
      expect(again).toMatchObject({ status: heard.status, body: { message: { id: heard.body.message.id } } });

      let work: { threadId: string; botId: string } | undefined;
      await expect.poll(async () => (work = (await f.work("Fix the footer"))[0]) !== undefined, POLL).toBe(true);
      expect(work).toMatchObject({ botId: bots.Theo!.id });
      expect((await f.room(channel.id)).tasks?.some((task) => task.title === "Fix the footer")).toBe(false);
      await expect.poll(async () => (await f.messages(work!.threadId)).some(botText), POLL).toBe(true);
      const workLines = await f.messages(work!.threadId);
      const brief = workLines.find((message) => message.role === "user")?.text;
      expect(brief).toContain("Fix the footer");
      expect(brief).toContain("It overlaps the signup button on Safari.");
      expect(workLines.filter(botText)).toHaveLength(1);

      await expect.poll(async () => (await f.messages(meeting.threadId)).filter(botText).at(-1)?.from?.name === "Maya"
        && recapAsks(await f.messages(meeting.threadId)).length > 0, POLL).toBe(true);
      const record = await f.messages(meeting.threadId);
      expect(endLines(record)).toHaveLength(1);
      expect(cards(record)[0]?.text).toContain("Theo: Fix the footer");
      const ask = recapAsks(record)[0];
      expect(ask?.text).toContain("Write its recap here");
      expect(ask?.text).toContain("- Theo: Fix the footer");
      expect((await f.room(channel.id)).tasks?.find((task) => task.threadId === meeting.threadId)?.title).toBe("Meeting · 18 Dec");

      const empty = (await f.startMeeting(channel.id)).meeting;
      await f.endMeeting(channel.id, empty);
      await expect.poll(async () => (await f.messages(empty.threadId)).map((message) => [message.from?.name, message.text]), POLL).toEqual([["Maya", "Nothing was said in this meeting."]]);

      await f.api("POST", `/api/groups/${channel.id}/messages`, { text: "Where are we on the launch email?", sendId: f.sendId() });
      await expect.poll(() => f.prompt().includes("Where are we on the launch email?"), POLL).toBe(true);
      expect(f.prompt()).not.toContain("live voice meeting");
    } finally {
      await f.close();
    }
  }, 180_000);

  it("starts the work of a bot that was still speaking when the call ended", async () => {
    const f = await meetingFixture();
    try {
      const { channel } = await f.team(["Maya", "Theo"]);
      const { meeting } = await f.startMeeting(channel.id);
      const held = await f.holdTurn(channel.id, meeting, "Theo, please fix the footer.");
      await f.take(held.tool, "Fix the footer", "It overlaps on Safari.");
      await f.endMeeting(channel.id, meeting);
      f.gate.close();
      await expect.poll(async () => {
        const [work] = await f.work("Fix the footer");
        return work ? (await f.messages(work.threadId)).filter(botText).length : 0;
      }, POLL).toBe(1);
      expect(cards(await f.messages(meeting.threadId))[0]?.text).not.toContain("Didn't start");
    } finally {
      await f.close();
    }
  }, 90_000);

  it("leaves the room's other threads alone, answers each quick line, and starts each bot's work once", async () => {
    const f = await meetingFixture();
    try {
      const { bots, channel } = await f.team(["Maya", "Theo", "Ravi"]);
      await f.api("PATCH", `/api/groups/${channel.id}`, { defaultResponder: { kind: "everyone" } });
      const meeting = (await f.startMeeting(channel.id)).meeting;
      const say = (text: string) => f.say(channel.id, meeting, text);

      f.route("Not sure.");
      expect(await say("What's left before Friday?")).toEqual(["Maya"]);
      f.route('{"answer":[2,3]}');
      expect(await say("Who is on the launch email?")).toEqual(["Theo", "Ravi"]);
      f.route("Not sure.");
      expect(await say("And after that?")).toEqual(["Ravi"]);

      const before = (await f.messages(meeting.threadId)).length;
      for (const line of ["Theo, first thing.", "Theo, second thing.", "Theo, third thing."]) expect((await f.post(channel.id, meeting, line)).status).toBeLessThan(300);
      await expect.poll(async () => (await f.messages(meeting.threadId)).slice(before).filter(botText).length === 3 && await f.idle(channel.id, meeting.threadId), POLL).toBe(true);
      const quick = (await f.messages(meeting.threadId)).slice(before);
      expect(quick.filter((message) => message.role === "user").map((message) => message.text)).toEqual(["Theo, first thing.", "Theo, second thing.", "Theo, third thing."]);
      expect(quick.filter(botText).map((message) => message.from?.name)).toEqual(["Theo", "Theo", "Theo"]);

      f.gate.open();
      const mainThread = channel.activeTaskId!;
      await f.api("POST", `/api/groups/${channel.id}/messages`, { text: "Draft the launch email, please.", threadId: mainThread, sendId: f.sendId() });
      await expect.poll(() => f.working(channel.id, mainThread), POLL).toBe(true);
      expect((await f.post(channel.id, meeting, "Theo, check the footer.")).status).toBeLessThan(300);
      await expect.poll(() => f.working(channel.id, meeting.threadId), POLL).toBe(true);
      await f.api("POST", `/api/groups/${channel.id}/interrupt`, { threadId: meeting.threadId });
      await expect.poll(() => f.idle(channel.id, meeting.threadId), POLL).toBe(true);
      expect(await f.working(channel.id, mainThread)).toBe(true);
      f.gate.close();
      await expect.poll(() => f.idle(channel.id, mainThread), POLL).toBe(true);

      const theo = await f.holdTurn(channel.id, meeting, "Theo, take the footer and the signup copy.");
      await f.take(theo.tool, "Fix the footer", "@everyone it overlaps the signup button.");
      await f.take(theo.tool, "Signup copy", "Shorter, one line.");
      await theo.release();
      const ravi = await f.holdTurn(channel.id, meeting, "Ravi, take the usage report.");
      await f.take(ravi.tool, "Usage report", "Numbers for November.");
      await ravi.release();
      await f.api("POST", `/api/groups/${channel.id}/holds`, { botId: bots.Ravi!.id, held: true });

      expect(await f.endMeeting(channel.id, meeting)).toMatchObject({ summary: { bots: 3, items: 3 } });
      expect(await f.endMeeting(channel.id, meeting)).not.toHaveProperty("summary");

      await expect.poll(async () => (await f.work("Fix the footer")).length + (await f.work("Signup copy")).length, POLL).toBe(2);
      expect(await f.work("Usage report")).toHaveLength(0);
      for (const title of ["Fix the footer", "Signup copy"]) {
        const threadId = (await f.work(title))[0]!.threadId;
        await expect.poll(async () => (await f.messages(threadId)).some(botText) && await f.workIdle(threadId), POLL).toBe(true);
        expect((await f.work(title))[0]!.botId).toBe(bots.Theo!.id);
      }

      await expect.poll(async () => (await f.messages(meeting.threadId)).filter(botText).at(-1)?.from?.name === "Maya"
        && recapAsks(await f.messages(meeting.threadId)).length > 0 && await f.idle(channel.id, meeting.threadId), POLL).toBe(true);
      const record = await f.messages(meeting.threadId);
      expect(endLines(record)).toHaveLength(1);
      expect(recapAsks(record)).toHaveLength(1);
      const card = cards(record).at(-1)?.text ?? "";
      expect(card).toContain("Theo: Fix the footer");
      expect(card).toContain("Theo: Signup copy");
      expect(card).toContain("Ravi: Usage report");
      expect(card).toContain("Didn't start: Ravi is on hold.");

      await f.api("POST", `/api/groups/${channel.id}/messages`, { text: "Theo, thanks, that's all.", threadId: meeting.threadId, sendId: f.sendId() });
      await expect.poll(async () => (await f.messages(meeting.threadId)).at(-1)?.role === "bot" && await f.idle(channel.id, meeting.threadId), POLL).toBe(true);
      expect(recapAsks(await f.messages(meeting.threadId))).toHaveLength(1);

      await f.api("POST", `/api/groups/${channel.id}/holds`, { botId: bots.Ravi!.id, held: false });
      const short = (await f.startMeeting(channel.id)).meeting;
      for (const line of ["Maya, anything new?", "Theo, anything new?", "Ravi, anything new?"]) await f.say(channel.id, short, line);
      await f.endMeeting(channel.id, short);
      await expect.poll(async () => (await f.messages(short.threadId)).some((message) => message.tool?.name === "No work was taken in this meeting."), POLL).toBe(true);
      const shortRecord = await f.messages(short.threadId);
      expect(endLines(shortRecord)).toHaveLength(1);
      expect(recapAsks(shortRecord)).toHaveLength(0);
    } finally {
      await f.close();
    }
  }, 240_000);

  it("keeps a meeting across a restart and finishes one stopped while ending, each step once", async () => {
    const f = await meetingFixture();
    try {
      const { bots, channel } = await f.team(["Maya", "Theo"]);
      await f.api("PATCH", `/api/groups/${channel.id}`, { defaultResponder: { kind: "member", botId: bots.Maya!.id } });
      const meeting = (await f.startMeeting(channel.id)).meeting;
      const theo = await f.holdTurn(channel.id, meeting, "Theo, take the footer.");
      await f.take(theo.tool, "Fix the footer", "It overlaps the signup button.");
      await theo.release();

      await f.restart();
      expect(await f.api("POST", `/api/groups/${channel.id}/meetings/${meeting.id}/beat`, { client: CLIENT })).toMatchObject({ meeting: { state: "open" } });
      expect((await f.room(channel.id)).tasks?.some((task) => task.title === "Fix the footer")).toBe(false);

      const file = join(f.dataDir, "room-meetings.json");
      await f.restart(() => {
        const saved = JSON.parse(readFileSync(file, "utf8")) as { meetings: Array<Record<string, unknown>> };
        const stopped = saved.meetings.find((one) => one.id === meeting.id)!;
        stopped.state = "closing";
        stopped.endReason = "hung_up";
        writeFileSync(file, JSON.stringify(saved));
      });
      const late = await f.post(channel.id, meeting, "One more thing.");
      expect(late).toMatchObject({ status: 409, body: { code: "meeting_over" } });
      const work = () => f.work("Fix the footer");
      await expect.poll(async () => (await work()).length, POLL).toBe(1);
      const workThread = (await work())[0]!.threadId;
      await expect.poll(async () => (await f.messages(workThread)).some(botText) && await f.workIdle(workThread), POLL).toBe(true);
      await expect.poll(async () => cards(await f.messages(meeting.threadId)).length, POLL).toBe(1);

      await f.restart();
      await expect.poll(async () => (await f.room(channel.id)).tasks?.some((task) => task.threadId === meeting.threadId), POLL).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await work()).toHaveLength(1);
      expect((await f.messages(workThread)).filter((message) => message.role === "user")).toHaveLength(1);
      const record = await f.messages(meeting.threadId);
      expect(endLines(record)).toHaveLength(1);
      expect(cards(record)).toHaveLength(1);
      expect(recapAsks(record)).toHaveLength(0);

      // With the meeting's record lost, its thread still holds a bot with Full access to the Ask level.
      await f.api("PATCH", `/api/bots/${bots.Maya!.id}`, { approvalMode: "full" });
      await f.restart(() => writeFileSync(file, "{"));
      const later = await f.holdTurn(channel.id, { threadId: meeting.threadId }, "Keep the footer in mind.");
      const fact = await later.tool("propose_team_memory", { action: "save", kind: "term", name: "Footer", detail: "The bar at the bottom of the site." });
      expect(fact.result?.isError, JSON.stringify(fact)).toBeFalsy();
      await expect.poll(async () => (await f.api("GET", "/api/decisions")).decisions.find(
        (row: { tool?: string; threadId?: string }) => row.tool === "propose_team_memory" && row.threadId === meeting.threadId,
      ), POLL).toMatchObject({ threadId: meeting.threadId, source: "level" });
      await later.release();
    } finally {
      await f.close();
    }
  }, 180_000);
});

describe.skipIf(process.platform === "win32")("a room meeting with its director", () => {
  const script = (...actions: unknown[]) => actions.map((action) => JSON.stringify(action)).join("\n");
  type Fixture = Awaited<ReturnType<typeof meetingFixture>>;
  const spoken = async (f: Fixture, meeting: Meeting) => (await f.messages(meeting.threadId)).filter(botText).map((message) => `${message.from!.name}: ${message.text}`);
  const heard = (f: Fixture, text: string) => f.directed().filter((entry) => entry.prompt.includes(text));

  it("runs on the lead’s selected model and effort, leaving each consulted bot on its own selection", async () => {
    const f = await meetingFixture(false, true);
    try {
      const { bots, channel } = await f.team(["Rocket", "Tango"]);
      const choose = (id: string, model: string, effort?: string) => f.api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "claude", model, effort } });
      await choose(bots.Tango!.id, "claude-opus-5-5", "high");
      await choose(bots.Rocket!.id, "claude-sonnet-5-5");
      await f.api("PATCH", `/api/groups/${channel.id}`, { defaultResponder: { kind: "member", botId: bots.Tango!.id } });
      f.direct({ "the timing": script({ say: "Tango", text: "Next week." }), "what did you ship": script({ consult: "Rocket", question: "What did you ship?" }) });
      const { meeting } = await f.startMeeting(channel.id);
      expect(await f.say(channel.id, meeting, "Rocket what did you ship")).toEqual(["Rocket"]);
      expect(f.directed()[0]).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
      const argv = f.dump()?.argv ?? [];
      expect(argv[argv.indexOf("--model") + 1]).toBe("claude-sonnet-5-5");
      expect(argv).not.toContain("--effort");
      await choose(bots.Tango!.id, "claude-sonnet-5-5", "medium");
      expect(await f.say(channel.id, meeting, "Tango what is the timing")).toEqual(["Tango"]);
      expect(f.directed().at(-1)).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium" });
      expect(f.directed().at(-1)?.prompt).toContain("already under way");
      await f.endMeeting(channel.id, meeting);
    } finally {
      await f.close();
    }
  }, 90_000);

  it("keeps a short handoff on the selected model even when a conversational bot uses quick replies in chat", async () => {
    const f = await meetingFixture(false, true);
    try {
      const { bots, channel } = await f.team(["Rocket", "Tango"]);
      await f.api("PATCH", `/api/bots/${bots.Tango!.id}`, {
        replyStyle: "conversational", modelSelection: { instanceId: "claude", model: "claude-opus-5-5", effort: "high" },
      });
      f.direct({ "Friday slot": script({ say: "Tango", text: "I'll take it." }, { task: "Tango", title: "Friday slot", brief: "The Friday morning slot." }) });
      const { meeting } = await f.startMeeting(channel.id);
      expect(await f.say(channel.id, meeting, "Tango, the Friday slot is yours")).toEqual(["Tango"]);
      await f.endMeeting(channel.id, meeting);
      const [work] = await f.work("Friday slot");
      expect(work?.botId).toBe(bots.Tango!.id);
      await expect.poll(() => f.prompt().includes("Friday slot"), POLL).toBe(true);
      const argv = f.dump()?.argv ?? [];
      expect(argv[argv.indexOf("--model") + 1]).toBe("claude-opus-5-5");
      expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
    } finally { await f.close(); }
  }, 90_000);

  it("hands the conversation from a warm Claude seat to a Codex lead without losing context or picking a cheaper model", async () => {
    const f = await meetingFixture(false, true, script({ say: "Tango", text: "Friday works." }));
    try {
      const { bots, channel } = await f.team(["Rocket", "Tango"]);
      const setLead = (botId: string) => f.api("PATCH", `/api/groups/${channel.id}`, { defaultResponder: { kind: "member", botId } });
      await f.api("PATCH", `/api/bots/${bots.Rocket!.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5" } });
      await f.api("PATCH", `/api/bots/${bots.Tango!.id}`, { modelSelection: { instanceId: "codex", model: "gpt-fake-default", effort: "high" } });
      await setLead(bots.Rocket!.id);
      f.direct({ "ship it": script({ say: "Rocket", text: "We could ship on Friday." }), "good for you": script({ say: "Rocket", text: "Wrong lead." }) });
      const { meeting } = await f.startMeeting(channel.id);
      expect(await f.say(channel.id, meeting, "When should we ship it")).toEqual(["Rocket"]);
      await setLead(bots.Tango!.id);
      expect(await f.say(channel.id, meeting, "Tango is that good for you")).toEqual(["Tango"]);
      expect(f.codexCalls()).toHaveLength(1);
      const { prompt, argv } = f.codexCalls()[0]!;
      expect(prompt).toContain("We could ship on Friday.");
      expect(argv[argv.indexOf("--model") + 1]).toBe("gpt-fake-default");
      expect(argv).toContain('model_reasoning_effort="high"');
      await f.endMeeting(channel.id, meeting);
    } finally { await f.close(); }
  }, 90_000);

  it("answers a bot’s own pending question through its existing request only after hang-up", async () => {
    const f = await meetingFixture(true, true);
    try {
      const { bots, channel } = await f.team(["Rocket", "Tango"]);
      const { id, activeTaskId: threadId } = bots.Rocket!;
      expect(threadId).toBeTruthy();
      const question = "Which project should I start with?";
      const choices = ["The redesign", "The report"];
      f.script({ [id]: { script: [{
        key: "q", match: ["ASK-ME"], timeoutMs: 60_000,
        steps: [{ server: "ogb", tool: "ask_user", arguments: { question, choices } }], reply: "I have the decision.",
      }] } });
      await f.api("POST", `/api/bots/${id}/messages`, { text: "ASK-ME", threadId, sendId: f.sendId() });
      const card = async () => (await f.api("GET", `/api/threads/${threadId}/messages`)).messages.find((m: Message) => m.kind === "options")?.card;
      await expect.poll(card, POLL).toMatchObject({ requestId: expect.any(String) });
      const { meeting } = await f.startMeeting(channel.id);
      expect(await f.say(channel.id, meeting, "Any blockers?")).toEqual(["Rocket"]);
      const view = (await f.messages(meeting.threadId)).findLast(m => m.meetingBlockers)?.meetingBlockers;
      expect(view?.current).toMatchObject({ botId: id, question, choices });
      await f.say(channel.id, meeting, "the report");
      expect((await card()).answered).toBeFalsy();
      const ended = await f.endMeeting(channel.id, meeting);
      expect(ended.summary.items).toBe(1);
      await expect.poll(card, POLL).toMatchObject({ answered: "answer", answeredText: expect.stringContaining("The report") });
      await expect.poll(async () => (await f.messages(threadId)).filter(botText).at(-1)?.text, POLL).toBe("I have the decision.");
    } finally {
      await f.close();
    }
  }, 90_000);

  it("hears Pepper's blocker from a plain work reply on the first group check and returns the decision to that chat", async () => {
    const f = await meetingFixture(true, true);
    try {
      const { bots, channel } = await f.team(["Rocket", "Tango", "Pepper"]);
      const room = channel.id, pepper = bots.Pepper!.id;
      const question = "Builds pass locally, but the dependency install times out on CI. How should I proceed?";
      const choices = ["Pin and cache dependencies", "Switch to a self-hosted runner", "Switch CI tools", "Wait for the CI provider"];
      const reply = [
        "**Mock blocker (practice only)**", "", question.replace("How should I proceed?", "**How should I proceed?**"), "",
        ...choices.map((label, i) => `${i + 1}. **${label}.** This explanation is longer than a button can hold. It covers the technical tradeoffs, the cost, and the effort to maintain it.`), "",
        "I'd recommend option 1. I'll raise this when you ask about blockers.",
      ].join("\n");
      f.script({
        [bots.Rocket!.id]: { turns: [{ reply: "Recap." }] },
        [pepper]: { turns: [{ reply }, { reply: "I'll look into the self-hosted runner." }] },
      });
      f.direct({ "mock blocker": script({ task: "Pepper", title: "Prepare a practice question", brief: "Prepare one for the next meeting." }) });
      const setup = (await f.startMeeting(room)).meeting;
      expect((await f.post(room, setup, "Pepper make a mock blocker for the next meeting")).status).toBeLessThan(300);
      await expect.poll(() => f.idle(room, setup.threadId), POLL).toBe(true);
      await f.endMeeting(room, setup);
      const [work] = await f.work("Prepare a practice question");
      expect(work?.botId).toBe(pepper);
      const source = () => f.messages(work!.threadId);
      await expect.poll(async () => (await source()).some(m => m.text === reply) && await f.workIdle(work!.threadId), POLL).toBe(true);
      expect(cards(await source())).toEqual([]);
      const recalled = "Nothing new, just the install timeout you parked.";
      const line = "Hey guys are there any blockers from anyone of you";
      const handoff = "Okay just leave this open right now I will come back to this later but rocket and tango do you guys have any blocker";
      f.direct({
        [line]: script({ blockers: true }),
        [handoff]: script({ choice: "later", also: [{ blockers: ["Rocket", "Tango"] }] }),
        "Pepper, any blockers?": script({ blockers: "Pepper", left: { Pepper: recalled } }),
        "Paper what is the blocker": script({ reopen: 1 }),
        "[Work review. Retry": script({ reviews: [{ id: 1, use: 1 }] }),
        "dependency install times out": script({ reviews: [{ id: 1, question: "The pipeline failed. Which fix?", choices }] }),
      });
      let { meeting } = await f.startMeeting(room);
      expect(await f.say(room, meeting, line)).toEqual(["Pepper"]);
      const spoken = (await f.messages(meeting.threadId)).filter(botText);
      expect(spoken).toHaveLength(1);
      expect(spoken[0]?.meetingBlockers).toMatchObject({ total: 1, current: { botId: pepper, question, choices } });
      expect(spoken[0]?.text).toContain("Switch CI tools");
      expect(spoken[0]?.text).not.toMatch(/recommend|explanation|tradeoffs/);
      const reviews = f.directed().filter(call => call.prompt.includes("practice only"));
      expect(reviews).toHaveLength(2);
      expect(reviews[1]?.prompt).toContain("[Work review. Retry");
      expect(reviews[1]?.model).toBe(reviews[0]?.model);
      const initialToken = spoken[0]!.meetingBlockers!.token;
      const click = (token: string, action: unknown) => f.call("POST", `/api/groups/${room}/meetings/${meeting.id}/blockers`, { token, action, client: CLIENT });
      expect(await f.say(room, meeting, handoff)).toEqual(["Pepper", "Rocket", "Tango"]);
      const responses = (await f.messages(meeting.threadId)).filter(botText).slice(-3);
      expect(responses[0]?.meetingBlockers).toMatchObject({ current: null, continuing: true, results: [{ botId: pepper, answer: null }] });
      expect(responses[1]?.text).toContain("Nothing pending");
      expect(responses[2]?.text).toContain("don’t see any open questions");
      expect((await click(initialToken, { pick: 2 })).status).toBe(409);
      const recall = async () => {
        expect(await f.say(room, meeting, "Pepper, any blockers?")).toEqual(["Pepper"]);
        const last = (await f.messages(meeting.threadId)).filter(botText).at(-1);
        expect(last?.text).toBe(recalled);
        expect(last?.meetingBlockers).toMatchObject({ current: null, continuing: true });
      };
      await recall();
      expect((await f.endMeeting(room, meeting)).summary.items).toBe(0);
      await expect.poll(() => f.idle(room, meeting.threadId), POLL).toBe(true);
      ({ meeting } = await f.startMeeting(room));
      await recall();
      expect(await f.say(room, meeting, "Paper what is the blocker")).toEqual(["Pepper"]);
      const again = (await f.messages(meeting.threadId)).findLast(m => m.meetingBlockers)?.meetingBlockers;
      expect(again?.current?.choices).toEqual(choices);
      expect((await click(initialToken, { pick: 1 })).status).toBe(409);
      expect((await click(again!.token, { pick: 1 })).status).toBe(200);
      expect(await f.say(room, meeting, "go back to Pepper")).toEqual(["Pepper"]);
      expect(await f.say(room, meeting, "the second one")).toEqual(["Pepper"]);
      expect(await f.say(room, meeting, "Any more blockers?")).toEqual(["Rocket"]);
      expect((await f.messages(meeting.threadId)).filter(botText).at(-1)?.text).toContain("don’t see any open questions");
      expect((await source()).filter(m => m.role === "user")).toHaveLength(1);
      const ended = await f.endMeeting(room, meeting);
      expect(ended.summary.items).toBe(1);
      await expect.poll(async () => (await source()).filter(m => m.role === "user").length, POLL).toBe(2);
      expect((await source()).filter(m => m.role === "user").at(-1)?.text).toContain(choices[1]);
      expect(f.directed().filter(call => call.prompt.includes("practice only"))).toHaveLength(2);
      await expect.poll(async () => (await source()).some(m => m.text === "I'll look into the self-hosted runner.") && await f.workIdle(work!.threadId), POLL).toBe(true);
      f.direct({ "I'll look into the self-hosted runner.": script({ reviews: [{ id: 1, none: true }] }) });
      const next = (await f.startMeeting(room)).meeting;
      expect(await f.say(room, next, "Any blockers?")).toEqual(["Rocket"]);
      const latest = (await f.messages(next.threadId)).filter(botText);
      expect(latest.at(-1)?.text).toContain("don’t see any open questions");
      expect(f.directed().at(-1)?.prompt).not.toContain("dependency install times out");
      await f.endMeeting(room, next);
    } finally { await f.close(); }
  }, 90_000);

  it("delivers the decision and two independent assignments from one sentence to the right three chats", async () => {
    const f = await meetingFixture(true, true);
    try {
      const { bots, channel } = await f.team(["Rocket", "Tango", "Pepper"]);
      const room = channel.id;
      const sourceReply = "Which prototype should I build?\n1. Mobile\n2. Web";
      f.script({
        [bots.Pepper!.id]: { turns: [{ reply: sourceReply }, { reply: "Comparison sent." }] },
        [bots.Rocket!.id]: { turns: [{ reply: "Recap." }, { reply: "Done." }, { reply: "Done." }] },
        [bots.Tango!.id]: { turns: [{ reply: "Done." }] },
      });
      f.direct({ "prepare one question": script({ task: "Pepper", title: "Prototype question", brief: "Prepare one question." }) });
      const start = (await f.startMeeting(room)).meeting;
      expect((await f.post(room, start, "Pepper prepare one question")).status).toBeLessThan(300);
      await expect.poll(() => f.idle(room, start.threadId), POLL).toBe(true);
      await f.endMeeting(room, start);
      const [source] = await f.work("Prototype question");
      expect(source?.botId).toBe(bots.Pepper!.id);
      await expect.poll(async () => (await f.messages(source!.threadId)).some(m => m.text === sourceReply) && await f.workIdle(source!.threadId), POLL).toBe(true);
      const part = "Don't build either just send a comparison instead";
      const line = part + " and Rocket audit the checkout page and Tango draft the release notes";
      const jobs = [
        { task: "Rocket", title: "Checkout audit", brief: "Audit the checkout page." },
        { task: "Tango", title: "Release notes", brief: "Draft the release notes." },
      ];
      f.direct({
        [line]: script({ resolve: "current", as: "alternative", text: "I'll compare the two.", part, also: jobs.flatMap(job => [
          { say: job.task, text: "I'll take the " + job.title + "." }, job,
        ]) }, { task: "Pepper", title: "Duplicate" }),
        "Which prototype should I build?": script({ reviews: [{ id: 1, use: 1 }] }),
      });
      const { meeting } = await f.startMeeting(room);
      expect(await f.say(room, meeting, "Any blockers?")).toEqual(["Pepper"]);
      expect(await f.say(room, meeting, line)).toEqual(["Pepper", "Rocket", "Tango"]);
      const result = (await f.messages(meeting.threadId)).findLast(m => m.meetingBlockers)?.meetingBlockers;
      expect(result).toMatchObject({ current: null, results: [{ botId: bots.Pepper!.id, answer: part }] });
      for (const job of jobs) expect(await f.work(job.title)).toHaveLength(0);
      expect((await f.endMeeting(room, meeting)).summary.items).toBe(3);
      await expect.poll(async () => (await f.messages(source!.threadId)).filter(m => m.role === "user").length, POLL).toBe(2);
      const decision = (await f.messages(source!.threadId)).findLast(m => m.role === "user");
      expect(decision?.text).toContain(part);
      expect(decision?.text).not.toMatch(/checkout page|release notes/i);
      for (const job of jobs) {
        const threads = await f.work(job.title);
        expect(threads).toHaveLength(1);
        expect(threads[0]?.botId).toBe(bots[job.task]!.id);
        const thread = threads[0]!.threadId;
        await expect.poll(async () => (await f.messages(thread)).filter(m => m.role === "user").length, POLL).toBe(1);
        const request = (await f.messages(thread)).find(m => m.role === "user");
        expect(request?.text).toContain(job.brief);
        expect(request?.text).not.toContain(part);
        expect(request?.text).not.toContain(jobs.find(other => other !== job)!.brief);
      }
      expect(await f.work("Duplicate")).toHaveLength(0);
    } finally { await f.close(); }
  }, 90_000);

  it("delivers a changed plan and its follow-up together, retires a cancelled question and asks neither again", async () => {
    const f = await meetingFixture(true, true);
    try {
      const { bots, channel } = await f.team(["Rocket", "Tango", "Pepper"]);
      const room = channel.id;
      const questions = [
        { name: "Tango", question: "Which project should I prototype first?", choices: ["A) Workflow orchestrator", "B) Browser-agent toolkit", "C) Document and data pipeline tool", "D) Voice and meeting-notes automation"] },
        { name: "Pepper", question: "Which category should I research in depth first?", choices: ["Project management", "Design and prototyping"] },
      ];
      f.script({
        [bots.Rocket!.id]: { turns: [{ reply: "Recap." }] },
        ...Object.fromEntries(questions.map(({ name, question, choices }) => [bots[name]!.id, { turns: [
          { steps: [{ tool: "show_widget", arguments: { widget: { type: "Card", title: "A question", children: [
            { type: "Text", value: question },
            { type: "Col", children: choices.map(label => ({ type: "Button", label, onClickAction: { type: "message", payload: { text: "Never replay this action" } } })) },
          ] } } }], reply: "My question is ready." },
          { reply: name === "Tango" ? "Here is the comparison." : "Unexpected restart." },
        ] }])),
      });
      const prepare = (await f.startMeeting(room)).meeting;
      f.direct({ "prepare for the call": script(...questions.map(({ name }) => ({ task: name, title: "Prepare a question", brief: "Prepare one question." }))) });
      expect((await f.post(room, prepare, "prepare for the call")).status).toBeLessThan(300);
      await expect.poll(() => f.idle(room, prepare.threadId), POLL).toBe(true);
      await f.endMeeting(room, prepare);
      const work = await f.work("Prepare a question");
      expect(work).toHaveLength(2);
      for (const task of work) await expect.poll(async () => cards(await f.messages(task.threadId)).length === 1 && await f.workIdle(task.threadId), POLL).toBe(true);
      const source = (owner: string) => work.find(item => item.botId === bots[owner]!.id)!.threadId;
      const requests = async (owner: string) => (await f.messages(source(owner))).filter(m => m.role === "user");
      const { meeting } = await f.startMeeting(room);
      const view = async () => (await f.messages(meeting.threadId)).findLast(m => m.meetingBlockers)?.meetingBlockers;
      const first = "Okay don't prototype anyone of them just tell me the information about each one of them";
      const extra = "So you can just give me the details and text in your chat and yeah that's it";
      const withdraw = "That project is gone, we don't need the research anymore.";
      f.direct({ "need to answer": script({ blockers: true }) });
      expect(await f.say(room, meeting, "Are there any blockers which are need to answer")).toEqual(["Tango"]);
      f.direct({ [first]: script({ resolve: "current", as: "alternative", text: "I'll describe all four instead." }, { task: "Tango", title: "Duplicate" }) });
      expect(await f.say(room, meeting, first)).toEqual(["Tango", "Pepper"]);
      expect((await view())?.current?.botId).toBe(bots.Pepper!.id);
      const oldToken = (await view())!.token;
      f.direct({ [extra]: script({ resolve: "previous", as: "add", text: "I'll put it in my chat." }) });
      expect(await f.say(room, meeting, extra)).toEqual(["Tango"]);
      expect(await view()).toMatchObject({ current: { botId: bots.Pepper!.id }, results: [{ botId: bots.Tango!.id, answer: first + "\n" + extra }] });
      expect((await f.call("POST", `/api/groups/${room}/meetings/${meeting.id}/blockers`, { token: oldToken, action: { pick: 1 }, client: CLIENT })).status).toBe(409);
      f.direct({ "any more blockers guys": script({ blockers: true, left: { Pepper: "Just the one I asked." } }) });
      expect(await f.say(room, meeting, "Are there any more blockers guys")).toEqual(["Pepper"]);
      expect((await f.messages(meeting.threadId)).filter(botText).at(-1)?.text).toBe("Just the one I asked.");
      expect((await view())?.current?.botId).toBe(bots.Pepper!.id);
      f.direct({ [withdraw]: script({ resolve: "current", as: "withdraw", text: "I'll drop this." }) });
      expect(await f.say(room, meeting, withdraw)).toEqual(["Pepper"]);
      expect((await view())?.current).toBeNull();
      expect(await requests("Tango")).toHaveLength(1);
      expect(await requests("Pepper")).toHaveLength(1);
      const ended = await f.endMeeting(room, meeting);
      expect(ended.summary.items).toBe(2);
      await expect.poll(async () => (await f.messages(source("Tango"))).some(m => m.text === "Here is the comparison."), POLL).toBe(true);
      const sent = await requests("Tango");
      expect(sent).toHaveLength(2);
      expect(sent[1]!.text).toContain(first + "\n" + extra);
      expect(sent[1]!.text).toContain("Browser-agent toolkit");
      expect(sent[1]!.text).not.toContain("Never replay");
      expect((await requests("Pepper")).at(-1)?.text).toContain(withdraw);
      expect((await f.messages(source("Pepper"))).filter(botText)).toHaveLength(1);
      expect(await f.work("Duplicate")).toHaveLength(0);
      f.direct({ "Here is the comparison.": script({ reviews: [{ id: 1, none: true }] }) });
      const again = (await f.startMeeting(room)).meeting;
      expect(await f.say(room, again, "Any blockers?")).toEqual(["Rocket"]);
      const fresh = (await f.messages(again.threadId)).filter(botText);
      expect(fresh.at(-1)?.text).toContain("don’t see any open questions");
      const scan = f.directed().at(-1)?.prompt;
      expect(scan).toContain("Here is the comparison.");
      expect(scan).not.toMatch(/Which project should I prototype|Which category should I research/);
      await f.endMeeting(room, again);
    } finally {
      await f.close();
    }
  }, 90_000);

  it("asks one prepared blocker at a time, through a spoken answer, a click, a correction and a deferral", async () => {
    const f = await meetingFixture(true, true);
    try {
      const questions = [
        { name: "Rocket", question: "Which repo should I look into first?", choices: ["A: Fastest growing", "B: Most stars", "C: Most relevant to AI agents", "D: Just a summary"] },
        { name: "Tango", question: "Which project should I prototype first?", choices: ["A) Workflow orchestrator", "B) Browser-agent toolkit"] },
        { name: "Pepper", question: "Which category should I research first?", choices: ["Project management", "Design and prototyping"] },
      ];
      const { bots, channel } = await f.team(questions.map(q => q.name));
      const room = channel.id;
      f.script(Object.fromEntries(questions.map(({ name, question, choices }) => [bots[name]!.id, { turns: [
        { steps: [{ tool: "show_widget", arguments: { widget: { type: "Card", title: "Blocker for the next meeting", children: [
          { type: "Text", value: question },
          { type: "Col", children: choices.map(label => ({ type: "Button", label, onClickAction: { type: name === "Rocket" ? "answer" : "message", payload: { text: label } } })) },
        ] } } }], reply: "My question is ready." }, { reply: "I have your answer." }, { reply: "Recap." },
      ] }])));
      const prepare = (await f.startMeeting(room)).meeting;
      f.direct({ "prepare for next time": script(...questions.flatMap(({ name }) => [
        { say: name, text: "I’ll prepare one." }, { task: name, title: "Prepare a blocker", brief: "Ask one question next time." },
      ])) });
      await f.say(room, prepare, "prepare for next time");
      await f.endMeeting(room, prepare);
      const work = await f.work("Prepare a blocker");
      expect(work).toHaveLength(3);
      for (const task of work) {
        await expect.poll(async () => cards(await f.messages(task.threadId)).length === 1 && await f.workIdle(task.threadId), POLL).toBe(true);
      }
      const { meeting } = await f.startMeeting(room);
      const view = async () => (await f.messages(meeting.threadId)).findLast(m => m.meetingBlockers)?.meetingBlockers;
      const click = (token: string, action: unknown, client = CLIENT) => f.call("POST", `/api/groups/${room}/meetings/${meeting.id}/blockers`, { token, action, client });
      f.direct({
        "what do you recommend": script({ say: "Rocket", text: "I'd start with AI agents." }),
        "Are there any brokers": script(...questions.map(({ name }) => ({ consult: name, question: "Any blockers?" }))),
      });
      expect(await f.say(room, meeting, "Are there any brokers")).toEqual(["Rocket"]);
      const first = (await view())!;
      expect(first).toMatchObject({ total: 3, current: { number: 1, botId: bots.Rocket!.id, question: questions[0]!.question, choices: questions[0]!.choices } });
      expect((await click(first.token, { pick: 1 }, "other-window")).status).toBe(403);
      expect((await click(first.token, { pick: 1, answer: "forged" })).status).toBe(400);
      expect((await click(first.token, { pick: 5 })).status).toBe(409);
      const replyToId = (await f.messages(meeting.threadId)).findLast(m => m.meetingBlockers)?.id;
      const initialReplies = (await f.messages(meeting.threadId)).filter(botText);
      const linesSent = () => f.directed().map(d => d.prompt).filter(prompt => prompt !== DIRECTOR_READY);
      const beforePause = linesSent();
      expect((await f.post(room, meeting, "Can you give me a moment?")).status).toBeLessThan(300);
      await expect.poll(() => f.idle(room, meeting.threadId), POLL).toBe(true);
      expect((await f.messages(meeting.threadId)).filter(botText)).toHaveLength(initialReplies.length);
      expect(await f.say(room, meeting, "Rocket A, Tango B")).toEqual(["Rocket"]);
      expect(linesSent()).toEqual(beforePause);
      expect(await view()).toEqual(first);
      expect(await f.say(room, meeting, "what do you recommend")).toEqual(["Rocket"]);
      expect((await f.messages(meeting.threadId)).filter(botText).at(-1)?.text).toBe("I'd start with AI agents.");
      expect((await view())?.token).toBe(first.token);
      await f.say(room, meeting, "go with option C");
      const second = (await view())!;
      expect(second.current).toMatchObject({ number: 2, botId: bots.Tango!.id, question: questions[1]!.question, choices: questions[1]!.choices });
      expect((await click(first.token, { pick: 1 })).status).toBe(409);
      const late = await f.call("POST", `/api/groups/${room}/messages`, { text: "the first one", threadId: meeting.threadId, meetingId: meeting.id, replyToId, sendId: f.sendId() });
      expect(late.status).toBeLessThan(300);
      await expect.poll(() => f.idle(room, meeting.threadId), POLL).toBe(true);
      expect((await view())?.token).toBe(second.token);
      await f.say(room, meeting, "Actually, make that A for Rocket");
      const corrected = (await view())!;
      expect(corrected.current).toEqual(second.current);
      expect(corrected.results).toMatchObject([{ botId: bots.Rocket!.id, answer: "A: Fastest growing" }]);
      expect((await click(second.token, { pick: 1 })).status).toBe(409);
      const picked = await click(corrected.token, { pick: 2 });
      expect(picked.status).toBe(200);
      const confirmed = (picked.body as { messages: Message[] }).messages;
      expect(confirmed.map(line => line.role)).toEqual(["user", "bot", "bot"]);
      expect(confirmed.at(-1)?.meetingBlockers).toEqual(await view());
      expect(confirmed.map(m => m.id)).toEqual((await f.messages(meeting.threadId)).slice(-3).map(m => m.id));
      expect((await view())?.current).toMatchObject({ number: 3, question: questions[2]!.question });
      expect((await click((await view())!.token, { review: 1 })).status).toBe(200);
      await f.say(room, meeting, "the second one");
      expect((await view())?.current?.number).toBe(3);
      expect((await click((await view())!.token, { later: true })).status).toBe(200);
      expect(await view()).toMatchObject({ current: null, results: [{ answer: "B: Most stars" }, { answer: "B) Browser-agent toolkit" }, { answer: null }] });
      const requests = async (threadId: string) => (await f.messages(threadId)).filter(m => m.role === "user");
      for (const task of work) expect(await requests(task.threadId)).toHaveLength(1);
      const ended = await f.endMeeting(room, meeting);
      expect(ended.summary.items).toBe(2);
      for (const { name, choices } of questions) {
        const task = work.find(t => t.botId === bots[name]!.id)!;
        const sent = await requests(task.threadId);
        expect(sent).toHaveLength(name === "Pepper" ? 1 : 2);
        if (name !== "Pepper") expect(sent[1]!.text).toContain(choices[1]);
      }
      expect((await click(first.token, { pick: 1 })).status).toBe(409);
    } finally {
      await f.close();
    }
  }, 120_000);

  it("answers a greeting once, hands out three misheard jobs, leaves the fourth teammate idle and starts the work after the call", async () => {
    const f = await meetingFixture(false, true);
    try {
      const { bots, channel } = await f.team(["Hazel", "Orbit", "Mochi", "Pesto"]);
      const { meeting } = await f.startMeeting(channel.id);
      const greeting = "hi everyone how are you all doing";
      const line = "okay so his I want you to research five competitors orbit look at get a propose for voice agents and emoji find three launch venues best to you do nothing";
      const jobs = [
        ["Hazel", "Research five competitors", "Research five competitors and say what each does best."],
        ["Orbit", "Review GitHub repos for voice agents", "Look at GitHub repos for voice agents and list the strongest ones."],
        ["Mochi", "Find three launch venues", "Find three venues that could host the launch."],
      ] as const;
      f.direct({
        [greeting]: script({ say: "Orbit", text: "Doing well, ready when you are." }),
        "five competitors": script(
          ...jobs.flatMap(([name, title, brief]) => [{ say: name, text: `${title}, on it.` }, { task: name, title, brief }]),
          { say: "Pesto", text: "Sitting this one out." },
        ),
      });
      expect(await f.say(channel.id, meeting, greeting)).toEqual(["Orbit"]);
      expect(await f.say(channel.id, meeting, line)).toEqual(["Hazel", "Orbit", "Mochi", "Pesto"]);
      expect(await spoken(f, meeting)).toEqual([
        "Orbit: Doing well, ready when you are.",
        ...jobs.map(([name, title]) => `${name}: ${title}, on it.`),
        "Pesto: Sitting this one out.",
      ]);
      const prompts = f.directed();
      expect(prompts.map((entry) => entry.prompt)).toEqual([DIRECTOR_READY, expect.stringContaining(greeting), expect.stringContaining(line)]);
      expect(new Set(prompts.map((entry) => entry.pid)).size).toBe(1);
      expect(prompts[2]!.prompt).not.toContain("already under way");
      expect(prompts[0]!.system).toContain("1. Hazel");
      expect(f.prompt()).not.toContain("five competitors");

      const ended = await f.endMeeting(channel.id, meeting);
      expect(ended.summary.items).toBe(3);
      const saved = JSON.parse(readFileSync(join(f.dataDir, "room-meetings.json"), "utf8")).meetings[0];
      expect(saved.items.map((item: { botId: string; title: string; details: string }) => [item.botId, item.title, item.details]))
        .toEqual(jobs.map(([name, title, brief]) => [bots[name]!.id, title, brief]));
      for (const item of saved.items as Array<{ threadId: string; botId: string; title: string }>) {
        await expect.poll(async () => (await f.messages(item.threadId)).some(botText) && await f.workIdle(item.threadId), POLL).toBe(true);
        expect((await f.work(item.title))[0]).toMatchObject({ botId: item.botId, threadId: item.threadId });
      }
    } finally {
      await f.close();
    }
  }, 120_000);

  it("tells the director once which words the person talked over", async () => {
    const f = await meetingFixture(false, true);
    try {
      const { channel } = await f.team(["Hazel", "Orbit"]);
      const { meeting } = await f.startMeeting(channel.id);
      f.direct({
        "where are we": script({ say: "Hazel", text: "The page is drafted. I still need the logo." }, { say: "Orbit", text: "The API check is done." }),
        "wait which page": script({ say: "Hazel", text: "The pricing page." }),
        "okay thanks": script({ say: "Hazel", text: "Sure." }),
      });
      await f.say(channel.id, meeting, "where are we");
      const [first, second] = (await f.messages(meeting.threadId)).filter(botText);
      await f.say(channel.id, meeting, "wait which page", { messageId: first!.id, heard: "The page is drafted.", unheard: [second!.id, "not-a-line"] });
      const note = JSON.stringify({ speaker: "Hazel", heard: "The page is drafted.", notHeard: [{ speaker: "Orbit", text: "The API check is done." }] });
      expect(f.directed().at(-1)!.prompt).toContain(note);
      await f.say(channel.id, meeting, "okay thanks");
      expect(f.directed().at(-1)!.prompt).not.toContain("talked over");
      await f.endMeeting(channel.id, meeting);
    } finally {
      await f.close();
    }
  }, 90_000);

  it("waits for the rest of an unfinished line, and answers it as it stands when nothing follows", async () => {
    const f = await meetingFixture(false, true);
    try {
      const { channel } = await f.team(["Hazel", "Orbit"]);
      const { meeting } = await f.startMeeting(channel.id);
      f.direct({
        "said nothing more": script({ say: "Hazel", text: "What would you like me to do?" }),
        "launch checklist": script({ say: "Orbit", text: "Drafting the launch checklist." }, { task: "Orbit", title: "Draft the launch checklist", brief: "Draft the checklist for the launch." }),
        "I want you to": script({ wait: true }),
      });
      const unfinished = async (text: string) => {
        expect((await f.post(channel.id, meeting, text)).status).toBeLessThan(300);
        await expect.poll(async () => heard(f, text).length > 0 && await f.idle(channel.id, meeting.threadId), POLL).toBe(true);
      };
      await unfinished("Hazel I want you to");
      expect(await spoken(f, meeting)).toEqual([]);
      await expect.poll(() => spoken(f, meeting), { timeout: 20_000, interval: 200 }).toEqual(["Hazel: What would you like me to do?"]);
      expect(heard(f, "said nothing more")[0]!.prompt).toContain("Hazel I want you to");

      await unfinished("Orbit I want you to");
      expect(await f.say(channel.id, meeting, "draft the launch checklist")).toEqual(["Orbit"]);
      const whole = heard(f, "Orbit I want you to draft the launch checklist");
      expect(whole).toHaveLength(1);
      expect(whole[0]!.prompt).toContain("kept talking");
      expect(heard(f, "said nothing more")).toHaveLength(1);
      expect((await f.endMeeting(channel.id, meeting)).summary.items).toBe(1);
    } finally {
      await f.close();
    }
  }, 120_000);

  it("treats a line it held as any other: each teammate its own question, and the facilitator when the director fails", async () => {
    const f = await meetingFixture(false, true);
    try {
      const { channel } = await f.team(["Drew", "Maya", "Theo", "Ravi"]);
      const { meeting } = await f.startMeeting(channel.id);
      const speakers = async () => (await f.messages(meeting.threadId)).filter(botText).map((message) => message.from!.name);
      const settled = async (names: string[]) => {
        await expect.poll(speakers, POLL).toEqual(names);
        await expect.poll(() => f.idle(channel.id, meeting.threadId), POLL).toBe(true);
      };
      f.direct({ "said nothing more": script({ consult: "Maya", question: "What is left on the banner?" }, { consult: "Theo", question: "Is the API up?" }), "Maya and Theo I": script({ wait: true }) });
      await f.post(channel.id, meeting, "Maya and Theo I");
      await settled(["Maya", "Theo"]);
      expect(f.prompt()).toContain('You are only asked this, as heard from User: [\\"Is the API up?\\"]');

      const line = "the one doing visuals could own the banner and for the API that's Theo then the outreach needs someone while Drew sits this out";
      f.direct({ "said nothing more": "I am not a script.", "Ravi": "I am not a script.", "the one doing visuals": script({ wait: true }) });
      f.facilitate([[2, "own the banner"], [3, "for the API"], [0, "the outreach"], [1, null]]);
      await f.post(channel.id, meeting, line);
      await settled(["Maya", "Theo", "Maya", "Theo", "Drew", "Drew"]);
      expect(f.facilitatorCalls()).toHaveLength(1);
      expect((await f.messages(meeting.threadId)).filter(botText).at(-1)?.text).toContain("the outreach");
      expect(await f.say(channel.id, meeting, "Ravi")).toEqual(["Ravi"]);
      expect(f.prompt()).toContain('The host assigned you only these parts (quoted speech): [\\"the outreach\\"]');
      await f.endMeeting(channel.id, meeting);
    } finally {
      await f.close();
    }
  }, 120_000);

  it("lets a teammate answer for themselves, withdraws dropped work, and carries on by name when the director cannot be read", async () => {
    const f = await meetingFixture(false, true);
    try {
      const { channel } = await f.team(["Hazel", "Theo"]);
      const { meeting } = await f.startMeeting(channel.id);
      f.direct({
        "what did you ship": script({ consult: "Theo", question: "What did you ship yesterday?" }),
        "forget the": script({ drop: "Hazel", title: "Rewrite the pricing page" }, { say: "Hazel", text: "Dropped it." }),
        "pricing page": script({ say: "Hazel", text: "Rewriting the pricing page." }, { task: "Hazel", title: "Rewrite the pricing page", brief: "Rewrite the pricing page." }),
        "quick thing": "I am not a script.",
      });
      expect(await f.say(channel.id, meeting, "Theo what did you ship yesterday")).toEqual(["Theo"]);
      expect(f.prompt()).toContain("You are only asked this");
      expect(f.prompt()).toContain("What did you ship yesterday?");

      expect(await f.say(channel.id, meeting, "Hazel rewrite the pricing page")).toEqual(["Hazel"]);
      expect(heard(f, "Hazel rewrite the pricing page")[0]!.prompt).toContain("[Theo said: ");
      expect(await f.say(channel.id, meeting, "actually forget the pricing page")).toEqual(["Hazel"]);

      expect(await f.say(channel.id, meeting, "Theo, quick thing.")).toEqual(["Theo"]);
      const retried = heard(f, "quick thing");
      expect(retried).toHaveLength(2);
      expect(new Set(retried.map((entry) => entry.pid)).size).toBe(2);
      expect(retried[1]!.prompt).toContain("already under way");

      expect(await f.say(channel.id, meeting, "Hazel rewrite the pricing page after all")).toEqual(["Hazel"]);
      expect((await f.endMeeting(channel.id, meeting)).summary.items).toBe(1);
    } finally {
      await f.close();
    }
  }, 120_000);
});
