import { EventEmitter } from "node:events";
import { closeSync, constants, openSync, readSync, appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ launches: [], onLaunch: null }));
vi.mock("electron", () => ({ app: { isPackaged: true, getPath: () => tmpdir() } }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal(),
  spawn: (file, args, options) => {
    const proc = new EventEmitter();
    const arg = flag => args[args.indexOf(flag) + 1];
    if (args.includes("-File")) {
      // Windows: the helper talks over pipes. A copy of its script is read while it runs.
      proc.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      proc.stdin = Object.assign(new EventEmitter(), { written: [], write(data, done) { this.written.push(data); done?.(); return true; } });
      proc.kill = () => { proc.killed = true; return true; };
      const script = arg("-File");
      fixture.launches.push({ proc, file, args, options, script, scriptText: readFileSync(script, "utf8") });
    } else {
      fixture.launches.push({ proc, args, output: arg("-o"), stop: arg("--stop-file"), finish: arg("--finish-file") });
    }
    fixture.onLaunch();
    return proc;
  },
}));

Object.defineProperty(process, "resourcesPath", { configurable: true, value: "/synthetic-speech-resources" });
const { startSpeech, stopSpeech, finishSpeech, speechBusy, speechTurn } = await import("./speech.mjs");

const platform = process.platform;
const PAGE_GONE = ["did-navigate", "render-process-gone"];
const start = (target, options, onLaunch) => new Promise(resolve => {
  fixture.onLaunch = () => { onLaunch?.(fixture.launches.at(-1)); resolve(); };
  startSpeech(target, options);
});
const launch = async () => {
  const events = [];
  let destroyed = false;
  const contents = Object.assign(new EventEmitter(), { send: (channel, body) => events.push({ channel, body }) });
  const win = Object.assign(new EventEmitter(), { isDestroyed: () => destroyed });
  // Electron: a destroyed BrowserWindow throws "Object has been destroyed" when its webContents is read.
  Object.defineProperty(win, "webContents", { get: () => { if (destroyed) throw new TypeError("Object has been destroyed"); return contents; } });
  const close = () => { destroyed = true; win.emit("closed"); };
  await start(win);
  return { ...fixture.launches.at(-1), events, win, contents, close };
};
const pageListeners = session => PAGE_GONE.map(event => session.contents.listenerCount(event));
const emit = (session, line) => appendFileSync(session.output, `${JSON.stringify(line)}\n`);

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
});
afterEach(() => {
  stopSpeech();
  for (const session of fixture.launches) session.proc.emit("close", 0);
  fixture.launches.length = 0;
  Object.defineProperty(process, "platform", { value: platform });
});

describe.skipIf(platform === "win32")("native speech file transport", () => {
  it("assembles utterances before delivering them and keeps partials partial for calls", async () => {
    const session = await launch();
    emit(session, { text: "最初の文章。", partial: true, utteranceFinal: true, speechStart: 0 });
    emit(session, { text: "次の文章。", partial: true });
    emit(session, { text: "", partial: false });
    session.proc.emit("close", 0);
    expect(session.events).toEqual([
      { channel: "speech:transcript", body: expect.objectContaining({ text: "最初の文章。", partial: true }) },
      { channel: "speech:transcript", body: { text: "最初の文章。 次の文章。", partial: true } },
      { channel: "speech:transcript", body: { text: "最初の文章。 次の文章。", partial: false } },
      { channel: "speech:end", body: { code: 0, reason: "completed" } },
    ]);
    expect(existsSync(session.output)).toBe(false);
  });

  it("rejects results and close events from a stopped session", async () => {
    const session = await launch();
    stopSpeech();
    expect(existsSync(session.stop)).toBe(true);
    emit(session, { text: "停止後の認識結果", partial: false });
    session.proc.emit("close", 0);
    expect(session.events).toEqual([]);
  });

  it("isolates a replacement session even if the older helper flushes late", async () => {
    const first = await launch();
    const second = await launch();
    emit(first, { text: "古い認識結果", partial: false });
    first.proc.emit("close", 0);
    emit(second, { text: "新しい認識結果", partial: false });
    second.proc.emit("close", 0);
    expect(first.events).toEqual([]);
    expect(second.events[0].body.text).toBe("新しい認識結果");
  });

  it("keeps push-to-talk finish separate from cancellation", async () => {
    const session = await launch();
    finishSpeech();
    expect(existsSync(session.finish)).toBe(true);
    expect(existsSync(session.stop)).toBe(false);
    emit(session, { text: "確定結果", partial: false });
    session.proc.emit("close", 0);
    expect(session.events[0].body.text).toBe("確定結果");
  });

  const sinkOf = () => {
    const heard = { lines: [], ends: [], replaced: 0 };
    return { heard, sink: { transcript: line => heard.lines.push(line), end: info => heard.ends.push(info), replaced: () => { heard.replaced += 1; } } };
  };
  const flag = (session, name) => session.args.includes(name) ? session.args[session.args.indexOf(name) + 1] : undefined;

  it("keeps a selected input for meeting pauses and never opens a default input for talk-over", async () => {
    const { heard, sink } = sinkOf();
    const meeting = { endpointMs: 2200, meetingNames: ["Rocket"], meetingPause: "decision", input: vi.fn() };
    startSpeech(sink, { ...meeting, talkOver: true });
    expect(heard.ends).toEqual([{ code: 2, reason: "no-echo-cancel" }]);
    expect(fixture.launches).toHaveLength(0);
    expect(meeting.input).not.toHaveBeenCalled();
    await start(sink, meeting);
    const session = fixture.launches.at(-1);
    expect(session.args).toContain("--pcm-input");
    expect(flag(session, "--meeting-pause")).toBe("decision");
  });

  it("only opts the native room mic into the requested pause detection", async () => {
    const meeting = { endpointMs: 2200, meetingNames: ["Rocket", "Tango"] };
    for (const mode of ["conversation", "decision"]) {
      await start(sinkOf().sink, { ...meeting, meetingPause: mode });
      const session = fixture.launches.at(-1);
      expect(flag(session, "--endpoint-ms")).toBe("2200");
      expect(flag(session, "--meeting-pause")).toBe(mode);
      expect(JSON.parse(readFileSync(flag(session, "--meeting-context"), "utf8"))).toEqual(meeting.meetingNames);
    }
    for (const options of [
      meeting, { endpointMs: 1700 }, { endpointMs: 2200, meetingPause: "conversation" },
      { ...meeting, meetingPause: "unknown" }, { meetingNames: [], meetingPause: "conversation" },
      { ...meeting, meetingPause: "conversation", finishOnRelease: ["control"] },
    ]) {
      await start(sinkOf().sink, options);
      expect(fixture.launches.at(-1).args).not.toContain("--meeting-pause");
    }
  });

  it("keeps one meeting session through the bots' turns and starts each line afresh", async () => {
    const { heard, sink } = sinkOf();
    const meeting = { endpointMs: 2200, meetingNames: ["Rocket"], meetingPause: "conversation", talkOver: true };
    await start(sink, { ...meeting, playing: true });
    const session = fixture.launches.at(-1);
    const turn = () => readFileSync(flag(session, "--turn-file"), "utf8");
    expect(session.args).toContain("--talk-over");
    expect(session.args).not.toContain("--meeting-pause");
    expect(turn()).toBe("playing");
    expect(speechTurn(sink, { playing: false, meetingPause: "decision" })).toBe(true);
    expect(turn()).toBe("decision");
    expect(speechTurn(sink, { playing: false })).toBe(true);
    expect(turn()).toBe("listening");
    expect(speechTurn({}, { playing: true })).toBe(false);
    expect(turn()).toBe("listening");
    for (const line of [{ fresh: true }, { text: "Hello there.", partial: true, utteranceFinal: true, speechStart: 0 }, { text: "", partial: false, listening: true },
      { voice: true }, { fresh: true }, { text: "Wait", partial: true }]) emit(session, line);
    session.proc.emit("close", 0);
    expect(heard.lines.map(({ text, partial, voice }) => voice ?? [text, partial])).toEqual([["Hello there.", true], ["Hello there.", false], true, ["Wait", true]]);
  });

  it("never leaves an ordinary mic open while a bot speaks", async () => {
    const { sink } = sinkOf();
    await start(sink, { endpointMs: 2200, meetingNames: ["Rocket"] });
    const session = fixture.launches.at(-1);
    expect(speechTurn(sink, { playing: false })).toBe(false);
    expect(speechBusy()).toBe(true);
    expect(speechTurn(sink, { playing: true })).toBe(false);
    expect(existsSync(session.stop)).toBe(true);
    expect(speechBusy()).toBe(false);
    for (const options of [{ talkOver: true }, { endpointMs: 2200, talkOver: true }, { meetingNames: [], talkOver: true }]) {
      await start(sink, options);
      expect(fixture.launches.at(-1).args).not.toContain("--talk-over");
    }
  });

  it("delivers a sink's session to the sink and tells the helper which keys end it", async () => {
    const { heard, sink } = sinkOf();
    await start(sink, { finishOnRelease: ["control", "option"] });
    const session = fixture.launches.at(-1);
    expect(flag(session, "--finish-on-release")).toBe("control,option");
    expect(speechBusy()).toBe(true);
    emit(session, { text: "what's on today", partial: false });
    session.proc.emit("close", 0);
    expect(heard.lines).toEqual([{ text: "what's on today", partial: false }]);
    expect(heard.ends).toEqual([{ code: 0, reason: "completed" }]);
    expect(speechBusy()).toBe(false);
  });
  it("tells a replaced sink, and never ends it", async () => {
    const { heard, sink } = sinkOf();
    await start(sink);
    const first = fixture.launches.at(-1);
    await launch();
    expect(heard.replaced).toBe(1);
    first.proc.emit("close", 0);
    expect(heard.ends).toEqual([]);
  });
  it("a page's stop or finish never touches a session it did not start", async () => {
    const { sink } = sinkOf();
    await start(sink);
    const session = fixture.launches.at(-1);
    const page = { isDestroyed: () => false, webContents: { send: () => {} } };
    stopSpeech(page); finishSpeech(page); stopSpeech(null);
    expect(existsSync(session.stop)).toBe(false);
    expect(existsSync(session.finish)).toBe(false);
    finishSpeech(sink); expect(existsSync(session.finish)).toBe(true);
    stopSpeech(sink); expect(existsSync(session.stop)).toBe(true);
    expect(speechBusy()).toBe(false);
  });
  it("a window's stop and finish reach the session that window started", async () => {
    const session = await launch();
    finishSpeech(session.win);
    expect(existsSync(session.finish)).toBe(true);
    stopSpeech(session.win);
    expect(existsSync(session.stop)).toBe(true);
    expect(speechBusy()).toBe(false);
  });
  it("another window's stop and finish leave a window's session alone", async () => {
    const session = await launch();
    const other = { isDestroyed: () => false, webContents: { send: () => {} } };
    stopSpeech(other); finishSpeech(other);
    expect(existsSync(session.stop)).toBe(false);
    expect(existsSync(session.finish)).toBe(false);
    expect(speechBusy()).toBe(true);
  });
  it("a window that closes stops the session it started, and an ended session lets go of its window", async () => {
    const session = await launch();
    expect(session.win.listenerCount("closed")).toBe(1);
    expect(pageListeners(session)).toEqual([1, 1]);
    session.close();
    expect(existsSync(session.stop)).toBe(true);
    expect(speechBusy()).toBe(false);
    expect(() => session.proc.emit("close", 0)).not.toThrow();
    expect(session.events).toEqual([]);
    expect(session.win.listenerCount("closed")).toBe(0);
    expect(pageListeners(session)).toEqual([0, 0]);
  });
  it("a window's page that reloads or navigates away stops the session it started; a route change inside the page does not", async () => {
    const session = await launch();
    session.contents.emit("did-navigate-in-page", {}, "http://127.0.0.1:8799/#/settings");
    expect(existsSync(session.stop)).toBe(false);
    expect(speechBusy()).toBe(true);
    session.contents.emit("did-navigate", {}, "http://127.0.0.1:8799/");
    expect(existsSync(session.stop)).toBe(true);
    expect(speechBusy()).toBe(false);
    session.proc.emit("close", 0);
    expect(session.events).toEqual([]);
    expect(session.win.listenerCount("closed")).toBe(0);
    expect(pageListeners(session)).toEqual([0, 0]);
  });
  it("a window's page whose renderer goes away stops the session it started", async () => {
    const session = await launch();
    session.contents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(existsSync(session.stop)).toBe(true);
    expect(speechBusy()).toBe(false);
    session.proc.emit("close", 0);
    expect(session.win.listenerCount("closed")).toBe(0);
    expect(pageListeners(session)).toEqual([0, 0]);
  });
  it("a window's session that ends on its own lets go of the window and its page", async () => {
    const session = await launch();
    emit(session, { text: "done", partial: false });
    session.proc.emit("close", 0);
    expect(session.events.at(-1)).toEqual({ channel: "speech:end", body: { code: 0, reason: "completed" } });
    expect(session.win.listenerCount("closed")).toBe(0);
    expect(pageListeners(session)).toEqual([0, 0]);
  });
  it("a window or page that goes away after its session was replaced leaves the new session alone", async () => {
    const first = await launch();
    const second = await launch();
    first.proc.emit("close", 0);
    for (const event of PAGE_GONE) first.contents.emit(event, {});
    first.close();
    expect(existsSync(second.stop)).toBe(false);
    expect(speechBusy()).toBe(true);
  });
  it("passes only known release modifiers", async () => {
    await start(sinkOf().sink, { finishOnRelease: ["control", "hyper", "control"] });
    expect(flag(fixture.launches.at(-1), "--finish-on-release")).toBe("control");
    await start(sinkOf().sink, { finishOnRelease: ["hyper"] });
    expect(fixture.launches.at(-1).args).not.toContain("--finish-on-release");
  });
});

describe("Windows speech helper", () => {
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32" });
  });
  const say = (session, ...lines) => session.proc.stdout.emit("data", lines.map(line => `${JSON.stringify(line)}\r\n`).join(""));

  it("listens through Windows' own recognizer in PowerShell, with no key, and hands the page what it hears", async () => {
    const session = await launch();
    expect(path.win32.basename(session.file).toLowerCase()).toBe("powershell.exe");
    expect(session.args).toEqual(expect.arrayContaining(["-NoProfile", "-NonInteractive", "-File", session.script]));
    expect(session.args.slice(-2)).toEqual(["-EndpointMs", "0"]);
    expect(session.options).toMatchObject({ windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    expect(session.scriptText).toContain("System.Speech.Recognition.SpeechRecognitionEngine");
    const onecore = path.join(path.dirname(session.script), "speech-helper-onecore.ps1");
    expect(session.scriptText).toContain("'speech-helper-onecore.ps1'");
    expect(readFileSync(onecore, "utf8")).toContain("Windows.Media.SpeechRecognition.SpeechRecognizer");
    expect(speechBusy()).toBe(true);
    say(session, { partial: true, text: "hello" });
    session.proc.stdout.emit("data", `${JSON.stringify({ partial: true, text: "hello there" }).slice(0, 9)}`);
    session.proc.stdout.emit("data", `${JSON.stringify({ partial: true, text: "hello there" }).slice(9)}\r\n`);
    say(session, { partial: false, text: "hello there" });
    session.proc.emit("close", 0);
    expect(session.events).toEqual([
      { channel: "speech:transcript", body: { partial: true, text: "hello" } },
      { channel: "speech:transcript", body: { partial: true, text: "hello there" } },
      { channel: "speech:transcript", body: { partial: false, text: "hello there" } },
      { channel: "speech:end", body: { code: 0, reason: "completed" } },
    ]);
    expect(existsSync(session.script)).toBe(false);
    expect(existsSync(onecore)).toBe(false);
    expect(speechBusy()).toBe(false);
  });

  it("asks the helper to end a call's turn after the quiet the call chose", async () => {
    await start({ transcript: () => {}, end: () => {}, replaced: () => {} }, { endpointMs: 900, finishOnRelease: ["control"] });
    const session = fixture.launches.at(-1);
    expect(session.args.slice(-2)).toEqual(["-EndpointMs", "900"]);
    expect(session.args).not.toContain("--finish-on-release");
  });

  it("tells the helper the app's language, and nothing that is not a language tag", async () => {
    await start({ transcript: () => {}, end: () => {}, replaced: () => {} }, { language: "es" });
    expect(fixture.launches.at(-1).args.slice(-4)).toEqual(["-EndpointMs", "0", "-Language", "es"]);
    await start({ transcript: () => {}, end: () => {}, replaced: () => {} }, { language: "pt-br", endpointMs: 900 });
    expect(fixture.launches.at(-1).args.slice(-4)).toEqual(["-EndpointMs", "900", "-Language", "pt-br"]);
    for (const language of ["es; Remove-Item C:\\", "-EndpointMs", "", 7]) {
      await start({ transcript: () => {}, end: () => {}, replaced: () => {} }, { language });
      expect(fixture.launches.at(-1).args).not.toContain("-Language");
    }
  });

  it("finishes through the helper's input, and a stop ends the helper without a late result", async () => {
    const session = await launch();
    finishSpeech(session.win);
    expect(session.proc.stdin.written).toEqual(["finish\n"]);
    expect(session.proc.killed).toBeUndefined();
    stopSpeech(session.win);
    expect(session.proc.killed).toBe(true);
    expect(speechBusy()).toBe(false);
    say(session, { partial: false, text: "too late" });
    session.proc.emit("close", 1);
    expect(session.events).toEqual([]);
    expect(existsSync(session.script)).toBe(false);
  });

  it("passes on the helper's own reason when it cannot listen", async () => {
    const session = await launch();
    say(session, { error: "speech-language-missing" });
    session.proc.emit("close", 1);
    expect(session.events).toEqual([
      { channel: "speech:transcript", body: { error: "speech-language-missing" } },
      { channel: "speech:end", body: { code: 1, reason: "speech-language-missing" } },
    ]);
  });

  it("ends with a start failure when PowerShell cannot run", async () => {
    const session = await launch();
    session.proc.emit("error", new Error("spawn ENOENT"));
    session.proc.emit("close", -4058);
    expect(session.events).toEqual([{ channel: "speech:end", body: { code: 1, reason: "helper-start-failed" } }]);
    expect(speechBusy()).toBe(false);
  });
});


it("waits for Windows desktop speech before requesting PCM and never opens a mic on OneCore", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const input = vi.fn();
  await start(sink, { input });
  const { args, proc, scriptText } = fixture.launches.at(-1);
  expect(args).toContain("-PcmInput");
  expect(scriptText.indexOf("error = 'microphone-choice'")).toBeGreaterThan(0);
  expect(scriptText.indexOf("error = 'microphone-choice'")).toBeLessThan(scriptText.indexOf("& $onecore"));
  proc.stdout.emit("data", '{"error":"microphone-choice"}\n');
  proc.emit("close", 1);
  expect(input).not.toHaveBeenCalled();
  expect(sink.end).toHaveBeenCalledWith({ code: 1, reason: "microphone-choice" });
});

it("forwards audio only for the current Windows session and closes capture on stop", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const close = vi.fn();
  const input = vi.fn(() => close);
  await start(sink, { input });
  const { proc } = fixture.launches.at(-1);
  proc.stdout.emit("data", '{"pcmReady":true}\n');
  expect(input).toHaveBeenCalledTimes(1);
  const [send] = input.mock.calls[0];
  send(Buffer.from([1, 0]));
  stopSpeech();
  send(Buffer.from([2, 0]));
  expect(proc.stdin.written).toEqual([Buffer.from([1, 0])]);
  expect(close).toHaveBeenCalledTimes(1);
  expect(sink.transcript).not.toHaveBeenCalled();
});

it.skipIf(platform === "win32")("selects PCM for Mac recordings and stops on a lost mic", async () => {
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const close = vi.fn();
  const input = vi.fn(() => close);
  await start(sink, { input, record: "/tmp/example", recordOnly: true },
    session => emit(session, { pcmReady: true }));
  const session = fixture.launches.at(-1);
  expect(session.args).toContain("--pcm-input");
  expect(input).toHaveBeenCalledTimes(1);
  input.mock.calls[0][1]();
  expect(close).toHaveBeenCalledOnce();
  expect(existsSync(session.stop)).toBe(true);
  expect(sink.end).toHaveBeenCalledWith({ code: 1, reason: "microphone-missing" });
});

it.each(["error", "callback", "success"])("handles Windows PCM completion on %s", async outcome => {
  Object.defineProperty(process, "platform", { value: "win32" });
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const close = vi.fn();
  const input = vi.fn(() => close);
  await start(sink, { input });
  const { proc } = fixture.launches.at(-1);
  proc.stdin.write = vi.fn(() => true);
  proc.stdin.end = vi.fn();
  proc.stdout.emit("data", '{"pcmReady":true}\n');
  input.mock.calls[0][0](Buffer.from([1, 0]));
  finishSpeech(sink);
  expect(proc.stdin.end).not.toHaveBeenCalled();
  const error = new Error("broken pipe");
  if (outcome !== "error") proc.stdin.write.mock.calls[0][1](outcome === "callback" ? error : undefined);
  proc.stdin.emit("error", error);
  expect(close).toHaveBeenCalledOnce();
  if (outcome === "success") {
    expect(proc.stdin.end).toHaveBeenCalledOnce();
    expect(sink.end).not.toHaveBeenCalled();
  } else {
    expect(proc.stdin.end).not.toHaveBeenCalled();
    expect(sink.end).toHaveBeenCalledOnce();
    expect(sink.end).toHaveBeenCalledWith({ code: 1, reason: "microphone-missing" });
  }
});

it("pauses Windows input until drain without resending accepted audio", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const flow = vi.fn();
  const input = vi.fn(() => Object.assign(vi.fn(), { flow }));
  await start(sink, { input });
  const { proc } = fixture.launches.at(-1);
  proc.stdout.emit("data", '{"pcmReady":true}\n');
  const [send, lost] = input.mock.calls[0];
  proc.stdin.write = vi.fn(() => false);
  send(Buffer.from([1, 0]));
  send(Buffer.from([2, 0]));
  expect(sink.end).not.toHaveBeenCalled();
  expect(flow.mock.calls).toEqual([["pause"]]);
  proc.stdin.emit("drain");
  expect(flow.mock.calls).toEqual([["pause"], ["resume"]]);
  expect(proc.stdin.write).toHaveBeenCalledTimes(2);
  lost("microphone-denied");
  expect(sink.end).toHaveBeenCalledWith({ code: 1, reason: "microphone-denied" });
});

it.each(["finish", "cancel", "endpoint"])("orders Windows PCM before EOF on %s and ignores late audio", async action => {
  Object.defineProperty(process, "platform", { value: "win32" });
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const close = Object.assign(vi.fn(), { flush: vi.fn() });
  const input = vi.fn(() => close);
  await start(sink, { input });
  const { proc } = fixture.launches.at(-1);
  proc.stdin.end = vi.fn(() => proc.stdin.written.push("EOF"));
  proc.stdout.emit("data", '{"pcmReady":true}\n');
  const [send] = input.mock.calls[0];
  const finish = action === "endpoint" ? () => proc.stdout.emit("data", '{"pcmDone":true}\n') : () => finishSpeech(sink);
  finish();
  finish();
  expect(close.flush).toHaveBeenCalledOnce();
  expect(proc.stdin.written).toEqual([]);
  if (action === "cancel") stopSpeech(sink);
  send(Buffer.from([1, 0]));
  close.flush.mock.calls[0][0]();
  send(Buffer.from([2, 0]));
  expect(proc.stdin.written).toEqual(action === "cancel" ? [] : [Buffer.from([1, 0]), "EOF"]);
  expect(close).toHaveBeenCalledOnce();
});

it.skipIf(platform === "win32")("waits for queued capture on Mac shortcut release", async () => {
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const close = Object.assign(vi.fn(), { flush: vi.fn() });
  await start(sink, { input: () => close, finishOnRelease: ["option"] }, session => {
    emit(session, { pcmReady: true });
    emit(session, { pcmFinish: true });
  });
  const session = fixture.launches.at(-1);
  expect(close.flush).toHaveBeenCalledOnce();
  expect(existsSync(session.finish)).toBe(false);
  close.flush.mock.calls[0][0]();
  expect(close).toHaveBeenCalledOnce();
  expect(existsSync(session.finish)).toBe(true);
});

it("rejects a stalled flush and ignores its late acknowledgment", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const close = Object.assign(vi.fn(), { flush: vi.fn() });
  await start(sink, { input: () => close });
  const { proc } = fixture.launches.at(-1);
  proc.stdin.end = vi.fn();
  proc.stdout.emit("data", '{"pcmReady":true}\n');
  vi.useFakeTimers();
  try {
    finishSpeech(sink);
    vi.runOnlyPendingTimers();
    close.flush.mock.calls[0][0]();
    expect(sink.end).toHaveBeenCalledWith({ code: 1, reason: "microphone-missing" });
    expect(proc.stdin.end).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it.skipIf(platform === "win32")("drains a full Mac FIFO in order before publishing finish", async () => {
  const sink = { transcript: vi.fn(), end: vi.fn() };
  const close = Object.assign(vi.fn(), { flow: vi.fn(), flush: done => done() });
  const input = vi.fn(() => close);
  let reader;
  await start(sink, { input }, session => {
    reader = openSync(session.args[session.args.indexOf("--lifeline-file") + 1], constants.O_RDONLY | constants.O_NONBLOCK);
    emit(session, { pcmReady: true });
  });
  const session = fixture.launches.at(-1);
  try {
    const [send] = input.mock.calls[0];
    const frames = [];
    for (let i = 0; i < 512 && !close.flow.mock.calls.length; i++) {
      frames.push(Buffer.alloc(4096, i % 256));
      send(frames.at(-1));
    }
    expect(close.flow).toHaveBeenCalledWith("pause");
    finishSpeech(sink);
    expect(existsSync(session.finish)).toBe(false);
    const expected = Buffer.concat(frames);
    const received = Buffer.alloc(expected.length);
    let offset = 0;
    await vi.waitFor(() => {
      while (offset < received.length) {
        try {
          const n = readSync(reader, received, offset, received.length - offset);
          if (!n) break;
          offset += n;
        } catch (error) {
          if (error.code !== "EAGAIN") throw error;
          break;
        }
      }
      expect(offset).toBe(expected.length);
      expect(existsSync(session.finish)).toBe(true);
    }, { interval: 5 });
    expect(received.equals(expected)).toBe(true);
    expect(sink.end).not.toHaveBeenCalled();
  } finally { closeSync(reader); }
});
