import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveGeminiSession, LiveGeminiTransport } from "../../shared/wire";
import { FISH_DELEGATE_TOOL, type FishSessionOptions } from "./live-call-fish";
import { MicResampler, pcm16ToFloat, type GeminiAudio } from "./live-call-gemini-audio";
import { EARS_QUIET_MS, geminiSessionStarter, type GeminiSocket } from "./live-call-gemini";
import { configureLiveMedia, liveMedia, resetLiveMedia, startLiveCall } from "./live-call-media";
import { callVoice } from "./live-call-voice";

const SESSION: LiveGeminiSession = {
  session_id: "gemini_1", token: "auth_tokens/a b", model: "models/gemini-3.8-live", expires_at: "",
  ws_url: "wss://gemini.example/ws/BidiGenerateContentConstrained",
};

class FakeSocket implements GeminiSocket {
  binaryType = "blob";
  readyState = 0;
  sent: Array<Record<string, any>> = [];
  closed: number | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close(code = 1000) { this.readyState = 3; this.closed = code; }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(message: Record<string, unknown>, binary = false) {
    const text = JSON.stringify(message);
    this.onmessage?.({ data: binary ? new TextEncoder().encode(text).buffer : text });
  }
  drop(code = 1011) { this.readyState = 3; this.onclose?.({ code }); }
}

class FakeAudio implements GeminiAudio {
  onIdle: (() => void) | null = null;
  played: number[] = [];
  playing = 0;
  flushed = 0;
  closed = false;
  mic: ((pcm: ArrayBuffer) => void) | null = null;
  micDropped = 0;
  constructor(readonly denied = false) {}
  dropMic() { this.micDropped += 1; }
  async startMic(onChunk: (pcm: ArrayBuffer) => void) {
    if (this.denied) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    this.mic = onChunk;
  }
  play(pcm: ArrayBuffer) { this.played.push(pcm.byteLength); this.playing += 1; }
  flush() { this.flushed += 1; this.playing = 0; }
  idle() { return this.playing === 0; }
  finish() { this.playing = 0; this.onIdle?.(); }
  close() { this.closed = true; }
}

function harness({ denied = false, activityStuckMs, earsOnly }: { denied?: boolean; activityStuckMs?: number; earsOnly?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const audios: FakeAudio[] = [];
  const start = geminiSessionStarter({
    openSocket: (url) => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    audio: () => { const audio = new FakeAudio(denied); audios.push(audio); return audio; },
    ...(activityStuckMs !== undefined ? { activityStuckMs } : {}),
  });
  const callbacks = {
    onConnect: vi.fn(), onDisconnect: vi.fn(), onModeChange: vi.fn(), onUserTranscript: vi.fn(), onAgentResponseDelta: vi.fn(), onNotice: vi.fn(), onError: vi.fn(),
  };
  const delegate = vi.fn(async (_params: Record<string, unknown>, _context: { callId: string }) => "On it.");
  const options: FishSessionOptions<LiveGeminiSession> = { sessionToken: SESSION, clientTools: { [FISH_DELEGATE_TOOL]: delegate }, clientToolTimeoutMs: 12_000, callbacks, ...(earsOnly ? { earsOnly } : {}) };
  const starting = start(options);
  const socket = () => sockets.at(-1)!;
  const connect = async () => {
    socket().open();
    socket().receive({ setupComplete: {} });
    return await starting;
  };
  return { sockets, audios, callbacks, delegate, starting, socket, connect, audio: () => audios.at(-1)! };
}

const AUDIO = btoa(String.fromCharCode(1, 0, 2, 0));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Longer than a tool call waits for more of what the person said. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 450));

describe("a Gemini Live session", () => {
  it("connects with the token, sends only the model and resumption, and joins once Gemini and the microphone are ready", async () => {
    const t = harness();
    expect(t.socket().url).toBe(`${SESSION.ws_url}?access_token=auth_tokens%2Fa%20b`);
    expect(t.socket().binaryType).toBe("arraybuffer");
    t.socket().open();
    expect(t.socket().sent).toEqual([{ setup: { model: SESSION.model, sessionResumption: {} } }]);
    expect(t.callbacks.onConnect).not.toHaveBeenCalled();
    t.socket().receive({ setupComplete: {} }, true);
    await t.starting;
    expect(t.callbacks.onConnect).toHaveBeenCalledWith({ sessionId: "gemini_1" });
    t.audio().mic!(new Int16Array([1, 2]).buffer);
    expect(t.socket().sent.at(-1)).toEqual({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: btoa(String.fromCharCode(1, 0, 2, 0)) } } });
  });

  it("rejects as the browser does when the microphone is refused, and closes the connection", async () => {
    const t = harness({ denied: true });
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
    await expect(t.starting).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(t.socket().closed).toBe(1000);
    expect(t.audio().closed).toBe(true);
    expect(t.callbacks.onConnect).not.toHaveBeenCalled();
  });

  it("rejects when Gemini closes before the setup is taken", async () => {
    const t = harness();
    t.socket().open();
    t.socket().drop(1008);
    await expect(t.starting).rejects.toMatchObject({ code: "gemini_1008" });
  });

  it("plays the agent, speaking until its turn is done and played, then listening", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } } });
    expect(t.audio().played).toEqual([4]);
    expect(t.callbacks.onModeChange).toHaveBeenLastCalledWith("speaking");
    t.socket().receive({ serverContent: { turnComplete: true } });
    expect(t.callbacks.onModeChange).toHaveBeenCalledTimes(1);
    t.audio().finish();
    expect(t.callbacks.onModeChange).toHaveBeenLastCalledWith("listening");
  });

  it("stops the agent's audio when the person talks over it", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
    t.socket().receive({ serverContent: { interrupted: true } });
    expect(t.audio().flushed).toBe(1);
    expect(t.callbacks.onModeChange).toHaveBeenLastCalledWith("listening");
  });

  it("captions the person as they speak, final once the agent answers, and the agent's whole turn", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { inputTranscription: { text: "check " } } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "my mail" } } });
    expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", text: "check my mail", final: false });
    t.socket().receive({ serverContent: { outputTranscription: { text: "Sure, " } } });
    expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", text: "check my mail", final: true });
    t.socket().receive({ serverContent: { outputTranscription: { text: "checking." } } });
    expect(t.callbacks.onAgentResponseDelta).toHaveBeenLastCalledWith({ segmentId: "a1", text: "Sure, checking." });
    t.socket().receive({ serverContent: { turnComplete: true } });
    t.socket().receive({ serverContent: { outputTranscription: { text: "Done." } } });
    expect(t.callbacks.onAgentResponseDelta).toHaveBeenLastCalledWith({ segmentId: "a1", text: "Done." });
  });

  it("hands a delegate call over once what was heard is final, and answers Gemini when the agent is idle", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { inputTranscription: { text: "book a table" } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: { request: "book a table" } }] } });
    expect(t.delegate).not.toHaveBeenCalled();
    await quiet();
    expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", text: "book a table", final: true });
    expect(t.delegate).toHaveBeenCalledWith({ request: "book a table" }, { callId: "fc_1" });
    await settle();
    expect(t.socket().sent.at(-1)).toEqual({ toolResponse: { functionResponses: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, response: { result: "On it.", scheduling: "WHEN_IDLE" } }] } });
  });

  it("passes the bot's updates on, answering only those meant to be heard", async () => {
    const t = harness();
    const session = await t.connect();
    session.sendUserMessage("[OpenMausBot] two emails", { audio: true });
    session.sendUserMessage("[OpenMausBot] still looking", { audio: false });
    expect(t.socket().sent.slice(-2)).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] two emails" }] }], turnComplete: true } },
      { clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] still looking" }] }], turnComplete: false } },
    ]);
  });

  it("holds the bot's updates while the agent speaks, so they do not cut it off", async () => {
    const t = harness();
    const session = await t.connect();
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
    session.sendUserMessage("[OpenMausBot] two emails", { audio: true });
    expect(t.socket().sent.at(-1)).not.toHaveProperty("clientContent");
    t.socket().receive({ serverContent: { turnComplete: true } });
    expect(t.socket().sent.at(-1)).not.toHaveProperty("clientContent");
    t.audio().finish();
    expect(t.socket().sent.at(-1)).toEqual({ clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] two emails" }] }], turnComplete: true } });
  });

  it("sends no microphone audio while muted", async () => {
    const t = harness();
    const session = await t.connect();
    await session.setMicMuted(true);
    expect(t.socket().sent.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
    const sent = t.socket().sent.length;
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent).toHaveLength(sent);
    expect(t.audio().micDropped).toBe(0);
    await session.setMicMuted(false);
    expect(t.audio().micDropped, "audio buffered while muted is dropped on unmute").toBe(1);
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent).toHaveLength(sent + 1);
  });

  it("hands a delegate call over only after what was heard, when Gemini sends the call first", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      const order: string[] = [];
      t.callbacks.onUserTranscript.mockImplementation(({ final }: { final: boolean }) => { if (final) order.push("heard"); });
      t.delegate.mockImplementation(async () => { order.push("delegate"); return "On it."; });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      expect(t.delegate).not.toHaveBeenCalled();
      t.socket().receive({ serverContent: { inputTranscription: { text: "book " } } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "a table" } } });
      expect(t.delegate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["heard", "delegate"]);
      expect(t.callbacks.onUserTranscript).toHaveBeenCalledWith({ segmentId: "s0", text: "book a table", final: true });
      // A call with no words heard at all still goes through.
      t.socket().receive({ serverContent: { turnComplete: true } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      vi.advanceTimersByTime(1_999);
      expect(t.delegate).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(t.delegate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the rest of the words when Gemini calls while they are still coming, and a later call for its own", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      const order: string[] = [];
      t.callbacks.onUserTranscript.mockImplementation(({ final, text }: { final: boolean; text: string }) => { if (final) order.push(text); });
      t.delegate.mockImplementation(async () => { order.push("delegate"); return "On it."; });
      t.socket().receive({ serverContent: { inputTranscription: { text: "book " } } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "a table" } } });
      expect(t.delegate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate"]);
      // Gemini waits for the answer without ending its turn; the next call is for words not yet heard.
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      expect(t.delegate).toHaveBeenCalledTimes(1);
      t.socket().receive({ serverContent: { inputTranscription: { text: "and a taxi" } } });
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate", "and a taxi", "delegate"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a held call waiting for the rest of the words when the agent's audio comes between them", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      const order: string[] = [];
      t.callbacks.onUserTranscript.mockImplementation(({ final, text }: { final: boolean; text: string }) => { if (final) order.push(text); });
      t.delegate.mockImplementation(async () => { order.push("delegate"); return "On it."; });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "book " } } });
      t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
      t.socket().receive({ serverContent: { outputTranscription: { text: "Sure." } } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "a table" } } });
      expect(t.delegate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate"]);
      // Words made final by the agent's audio before a call came still wait a moment for more.
      t.socket().receive({ serverContent: { turnComplete: true } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "and a " } } });
      t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "taxi" } } });
      expect(t.delegate).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate", "and a ", "taxi", "delegate"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a call Gemini cancels: a held one never runs, a running one's answer is not sent", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ toolCallCancellation: { ids: ["fc_1"] } });
      vi.advanceTimersByTime(2_000);
      expect(t.delegate).not.toHaveBeenCalled();
      let finish: (value: string) => void = () => undefined;
      t.delegate.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
      t.socket().receive({ serverContent: { inputTranscription: { text: "book a table" } } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      vi.advanceTimersByTime(400);
      expect(t.delegate).toHaveBeenCalledTimes(1);
      t.socket().receive({ toolCallCancellation: { ids: ["fc_2"] } });
      finish("On it.");
      await vi.advanceTimersByTimeAsync(0);
      expect(t.socket().sent.some((message) => "toolResponse" in message)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on over a new connection with the resumption handle when Gemini ends one", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().receive({ goAway: { timeLeft: "5s" } });
    t.socket().drop(1000);
    expect(t.sockets).toHaveLength(2);
    t.socket().open();
    expect(t.socket().sent).toEqual([{ setup: { model: SESSION.model, sessionResumption: { handle: "h-2" } } }]);
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent, "nothing but the setup before Gemini takes it").toHaveLength(1);
    t.socket().receive({ setupComplete: {} });
    expect(t.callbacks.onDisconnect).not.toHaveBeenCalled();
    expect(t.callbacks.onConnect).toHaveBeenCalledTimes(1);
    expect(t.audios).toHaveLength(1);
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent.at(-1)).toHaveProperty("realtimeInput");
  });

  it("keeps tool answers and updates made between connections for the resumed one, in order", async () => {
    const t = harness();
    const session = await t.connect();
    let answer!: (result: string) => void;
    t.delegate.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    t.socket().receive({ serverContent: { inputTranscription: { text: "x" } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: { request: "x" } }] } });
    await quiet();
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().drop(1000);
    answer("On it.");
    await settle();
    session.sendUserMessage("[OpenMausBot] done", { audio: true });
    t.socket().open();
    expect(t.socket().sent).toHaveLength(1);
    t.socket().receive({ setupComplete: {} });
    expect(t.socket().sent.slice(1).map((m) => Object.keys(m)[0])).toEqual(["toolResponse", "clientContent"]);
  });

  it("answers a tool call the resumed session never saw as the bot's words, not as a tool response", async () => {
    const t = harness();
    await t.connect();
    let answer!: (result: string) => void;
    t.delegate.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "x" } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
    await quiet();
    t.socket().receive({ sessionResumptionUpdate: { resumable: false } });
    t.socket().drop(1000);
    t.socket().open();
    expect(t.socket().sent).toEqual([{ setup: { model: SESSION.model, sessionResumption: { handle: "h-2" } } }]);
    t.socket().receive({ setupComplete: {} });
    answer("On it.");
    await settle();
    expect(t.socket().sent.slice(1)).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] On it." }] }], turnComplete: true } },
    ]);
  });

  it("ends the call when a resumed connection is refused instead of trying again", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().receive({ goAway: { timeLeft: "1s" } });
    t.socket().drop(1000);
    t.socket().open();
    t.socket().drop(1008);
    expect(t.sockets).toHaveLength(2);
    expect(t.callbacks.onDisconnect).toHaveBeenCalledWith({ reason: "conversation_timeout" });
    expect(t.audio().closed).toBe(true);
  });

  it("ends the call when a connection drops with nothing to resume, saying whether Gemini's time ran out", async () => {
    const lost = harness();
    await lost.connect();
    lost.socket().drop();
    expect(lost.callbacks.onDisconnect).toHaveBeenCalledWith({ reason: "connection_lost" });
    expect(lost.audio().closed).toBe(true);
    const timedOut = harness();
    await timedOut.connect();
    timedOut.socket().receive({ goAway: { timeLeft: "1s" } });
    timedOut.socket().drop();
    expect(timedOut.callbacks.onDisconnect).toHaveBeenCalledWith({ reason: "conversation_timeout" });
  });

  it("on end closes the connection and the audio without reporting a disconnect", async () => {
    const t = harness();
    const session = await t.connect();
    await session.end();
    expect(t.socket().closed).toBe(1000);
    expect(t.audio().closed).toBe(true);
    session.sendUserMessage("late");
    expect(t.socket().sent.at(-1)).not.toHaveProperty("clientContent");
    expect(t.callbacks.onDisconnect).not.toHaveBeenCalled();
  });

  it("shows a notice when ACTIVITY_START is not followed by ACTIVITY_END, and clears it once heard", async () => {
    vi.useFakeTimers();
    try {
      const t = harness({ activityStuckMs: 5_000 });
      await t.connect();
      t.socket().receive({ voiceActivity: { voiceActivityType: "ACTIVITY_START" } });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(t.callbacks.onNotice).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(t.callbacks.onNotice).toHaveBeenCalledWith(expect.stringContaining("mute"));
      t.socket().receive({ voiceActivity: { voiceActivityType: "ACTIVITY_END" } });
      expect(t.callbacks.onNotice).toHaveBeenLastCalledWith(null);

      t.callbacks.onNotice.mockClear();
      t.socket().receive({ voiceActivity: { voiceActivityType: "ACTIVITY_START" } });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.callbacks.onNotice).toHaveBeenCalledTimes(1);
      t.socket().receive({ serverContent: { inputTranscription: { text: "hello" } } });
      expect(t.callbacks.onNotice).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a Gemini Live session that only hears", () => {
  afterEach(() => vi.useRealTimers());
  const said = (t: ReturnType<typeof harness>) => t.callbacks.onUserTranscript.mock.calls.map(([event]) => event).filter((event) => event.final).map((event) => event.text);

  it("never plays, shows or acts on what Gemini says, and ends each utterance when Gemini starts answering", async () => {
    const t = harness({ earsOnly: true });
    await t.connect();
    t.socket().receive({ serverContent: { inputTranscription: { text: "what's on " } } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "my calendar" } } });
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] }, outputTranscription: { text: "You have" } } });
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: { request: "calendar" } }] } });
    t.socket().receive({ serverContent: { turnComplete: true } });
    await settle();
    expect(said(t)).toEqual(["what's on my calendar"]);
    expect(t.audio().played).toEqual([]);
    expect(t.callbacks.onModeChange).not.toHaveBeenCalled();
    expect(t.callbacks.onAgentResponseDelta).not.toHaveBeenCalled();
    expect(t.delegate).not.toHaveBeenCalled();
    expect(t.socket().sent.some((message) => "toolResponse" in message || "clientContent" in message)).toBe(false);
  });

  it("keeps words that trail Gemini's answer, and a person who talks over that answer, as utterances of their own", async () => {
    vi.useFakeTimers();
    const t = harness({ earsOnly: true });
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    t.socket().receive({ serverContent: { outputTranscription: { text: "Okay" } } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "book a table" } } });
    await vi.advanceTimersByTimeAsync(450);
    expect(said(t)).toEqual(["book a table"]);
    t.socket().receive({ serverContent: { interrupted: true } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "for two" } } });
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } } });
    expect(said(t)).toEqual(["book a table", "for two"]);
  });

  it("keeps consecutive completed turns separate when Gemini sends no answer", async () => {
    const t = harness({ earsOnly: true });
    await t.connect();
    t.socket().receive({ serverContent: { inputTranscription: { text: "hello" } } });
    t.socket().receive({ serverContent: { turnComplete: true } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "can you hear me" }, turnComplete: true } });
    expect(said(t)).toEqual(["hello", "can you hear me"]);
  });

  it("does not split speech across an interruption or the end of a previous answer", async () => {
    const t = harness({ earsOnly: true });
    await t.connect();
    t.socket().receive({ serverContent: { outputTranscription: { text: "Okay" } } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "book " } } });
    t.socket().receive({ serverContent: { turnComplete: true } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "a " }, interrupted: true, turnComplete: true } });
    expect(said(t)).toEqual([]);
    t.socket().receive({ serverContent: { inputTranscription: { text: "table" }, turnComplete: true } });
    expect(said(t)).toEqual(["book a table"]);
  });

  it("ends an utterance Gemini does not answer after a pause", async () => {
    vi.useFakeTimers();
    const t = harness({ earsOnly: true });
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    t.socket().receive({ serverContent: { inputTranscription: { text: "hello" } } });
    await vi.advanceTimersByTimeAsync(EARS_QUIET_MS - 1);
    expect(said(t)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(said(t)).toEqual(["hello"]);
  });
});

describe("Gemini call audio", () => {
  it("resamples the microphone to 16 kHz in 100 ms chunks, across calls", () => {
    const resampler = new MicResampler(48_000);
    const input = new Float32Array(2_400).fill(0.5);
    expect(resampler.push(input)).toEqual([]);
    const chunks = resampler.push(input);
    expect(chunks).toHaveLength(1);
    const pcm = new Int16Array(chunks[0]!);
    expect(pcm).toHaveLength(1_600);
    expect(pcm.every((s) => s === Math.round(0.5 * 0x7fff) || s === Math.floor(0.5 * 0x7fff))).toBe(true);
  });

  it("reads Gemini's 16-bit little-endian PCM", () => {
    expect(Array.from(pcm16ToFloat(new Int16Array([0, 16384, -32768]).buffer))).toEqual([0, 0.5, -1]);
  });
});

describe("a Gemini Live call on screen", () => {
  const live = { callId: "c1", botId: "b1", threadId: "t1", client: "web", voice: "agent", startedAt: 5, status: "connecting" } as const;
  const transport: LiveGeminiTransport = { type: "gemini", session: SESSION, relayToken: "relay-token" };

  beforeEach(() => {
    vi.stubGlobal("window", { ogb: { speechStop: vi.fn(async () => {}) } });
    resetLiveMedia();
  });
  afterEach(() => { resetLiveMedia(); vi.unstubAllGlobals(); });

  it("asks the harness for a session without an offer and starts Gemini's, not Fish's", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === "/api/live/session") return { call: live, transport };
      return { commands: [], closed: false };
    });
    const startFish = vi.fn();
    const startGemini = vi.fn(async () => ({ sendUserMessage: vi.fn(), setMicMuted: vi.fn(async () => {}), end: vi.fn(async () => {}) }));
    const getUserMedia = vi.fn();
    configureLiveMedia({ request: request as never, startFish: startFish as never, startGemini: startGemini as never, getUserMedia: getUserMedia as never, createPeer: vi.fn() as never });
    await startLiveCall({ botId: "b1", threadId: "t1", provider: "gemini" });
    const [, init] = request.mock.calls.find(([path]) => path === "/api/live/session")! as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ botId: "b1", threadId: "t1", client: "web" });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(startFish).not.toHaveBeenCalled();
    expect(startGemini).toHaveBeenCalledWith(expect.objectContaining({ sessionToken: SESSION }));
    expect(liveMedia()).toMatchObject({ phase: "starting", callId: "c1", provider: "gemini" });
  });

  it("asks for a verbatim call when wanted, hears only, and says the harness's words in the bot's read-aloud voice", async () => {
    const commands: Array<{ commands: unknown[]; closed: boolean }> = [{ commands: [{ type: "append", kind: "speech", content: "Goodbye.", delegationId: null }], closed: false }];
    let release: (() => void) | null = null;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/live/session") return { call: live, transport: { ...transport, verbatim: true } };
      if (!JSON.parse(String(init?.body)).wait) return { commands: [], closed: false };
      while (!commands.length) await new Promise<void>((resolve) => { release = resolve; });
      return commands.shift();
    });
    const startGemini = vi.fn(async () => ({ sendUserMessage: vi.fn(), setMicMuted: vi.fn(async () => {}), end: vi.fn(async () => {}) }));
    const say = vi.spyOn(callVoice, "say").mockImplementation(() => {});
    configureLiveMedia({ request: request as never, startGemini: startGemini as never, getUserMedia: vi.fn() as never, createPeer: vi.fn() as never });
    await startLiveCall({ botId: "b1", threadId: "t1", provider: "gemini", verbatim: { voiceId: "Samantha", playbackRate: 1.25 } });
    const [, init] = request.mock.calls.find(([path]) => path === "/api/live/session")! as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ botId: "b1", threadId: "t1", client: "web", verbatim: true });
    expect(startGemini).toHaveBeenCalledWith(expect.objectContaining({ earsOnly: true }));
    expect(liveMedia().verbatim).toBe(true);
    expect(callVoice.speaksFor("t1")).toEqual({ botId: "b1", threadId: "t1", voiceId: "Samantha", playbackRate: 1.25 });
    await vi.waitFor(() => expect(say).toHaveBeenCalledWith("Goodbye."));
    resetLiveMedia();
    (release as (() => void) | null)?.();
    expect(callVoice.speaksFor("t1")).toBeNull();
    say.mockRestore();
  });

  it("tells the person when Gemini will answer by itself because the bot has no read-aloud voice", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === "/api/live/session") return { call: live, transport };
      return { commands: [], closed: false };
    });
    const startGemini = vi.fn(async () => ({ sendUserMessage: vi.fn(), setMicMuted: vi.fn(async () => {}), end: vi.fn(async () => {}) }));
    configureLiveMedia({ request: request as never, startGemini: startGemini as never, getUserMedia: vi.fn() as never, createPeer: vi.fn() as never });
    await startLiveCall({ botId: "b1", threadId: "t1", provider: "gemini", verbatim: {} });
    expect(startGemini).toHaveBeenCalledWith(expect.not.objectContaining({ earsOnly: true }));
    expect(callVoice.speaksFor("t1")).toBeNull();
    expect(liveMedia().notice).toBe("Gemini answers by itself on this call. Set up a read-aloud voice for this bot to hear its own replies word for word.");
  });
});
