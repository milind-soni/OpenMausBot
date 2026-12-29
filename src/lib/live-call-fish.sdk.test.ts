import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveFishTransport } from "../../shared/wire";
import { t } from "./i18n";
import { FishCall, type FishSessionOptions, startFishAgentSession } from "./live-call-fish";
import { chooseMicrophone, chosenMicrophoneMissing } from "./microphone";

// The event names `@fishaudio/agent-client` 1.0.0 accepts as `on<Event>` callbacks; it does not export them at runtime.
const FISH_EVENTS = ["connect", "disconnect", "statusChange", "modeChange", "userTranscript", "agentResponseDelta",
  "agentResponse", "message", "toolCallStarted", "toolCallCompleted", "toolCallFailed", "error"];

const sdk = vi.hoisted(() => ({ publishTrack: vi.fn(async (_track: unknown, _options?: unknown) => ({})), setMicMuted: vi.fn(async () => {}), end: vi.fn(async () => {}) }));
const start = vi.hoisted(() => vi.fn(async (_options: { callbacks?: Record<string, unknown>; microphone?: boolean }) => ({
  sendUserMessage: () => {}, setMicMuted: sdk.setMicMuted, end: sdk.end,
  getRoom: () => ({ localParticipant: { publishTrack: sdk.publishTrack } }),
})));
vi.mock("@fishaudio/agent-client", () => ({ AgentSession: { start } }));
// livekit-client 2.23.0's wrapper: it sets the raw track's `enabled` from its own mute state when it takes the track.
const livekit = vi.hoisted(() => ({
  LocalAudioTrack: class {
    readonly isLocal = true;
    readonly kind = "audio";
    isMuted = false;
    constructor(readonly mediaStreamTrack: { enabled: boolean }) { mediaStreamTrack.enabled = true; }
    async mute() { this.isMuted = true; this.mediaStreamTrack.enabled = false; return this; }
    async unmute() { this.isMuted = false; this.mediaStreamTrack.enabled = true; return this; }
  },
}));
vi.mock("livekit-client", () => livekit);

const transport: LiveFishTransport = {
  type: "fish",
  relayToken: "relay-token",
  session: { transport: "livekit", session_id: "sess_1", expires_at: "", max_duration_seconds: 900, livekit_url: "wss://lk.example", token: "jwt" },
};

describe("starting a Fish Audio Live session", () => {
  it("hands the SDK only callbacks named after its events", async () => {
    const call = new FishCall(transport, {
      request: vi.fn(async () => ({ commands: [], closed: true })) as never,
      connected: vi.fn(), heard: vi.fn(), said: vi.fn(), notice: vi.fn(), ended: vi.fn(), now: () => 0,
    }, startFishAgentSession);
    await call.start();
    call.close();

    const keys = Object.keys(start.mock.calls[0]![0].callbacks ?? {});
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(FISH_EVENTS.map((event) => `on${event[0]!.toUpperCase()}${event.slice(1)}`)).toContain(key);
  });

  it("still forwards the call's own events", async () => {
    const callbacks = { onConnect: vi.fn(), onDisconnect: vi.fn(), onModeChange: vi.fn(), onUserTranscript: vi.fn(),
      onAgentResponseDelta: vi.fn(), onNotice: vi.fn(), onError: vi.fn() } satisfies FishSessionOptions["callbacks"];
    start.mockClear();
    await startFishAgentSession({ sessionToken: transport.session, clientTools: {}, clientToolTimeoutMs: 1, callbacks });
    const passed = start.mock.calls[0]![0].callbacks!;
    expect(passed).toEqual({ onConnect: callbacks.onConnect, onDisconnect: callbacks.onDisconnect, onModeChange: callbacks.onModeChange,
      onUserTranscript: callbacks.onUserTranscript, onAgentResponseDelta: callbacks.onAgentResponseDelta, onError: callbacks.onError });
  });
});

class FakeTrack extends EventTarget {
  readonly kind = "audio";
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  stop = vi.fn();
}

describe("a Fish Audio session on the chosen microphone", () => {
  const saved = new Map<string, string>();
  let track: FakeTrack;
  let getUserMedia: ReturnType<typeof vi.fn>;
  const callbacks = () => ({ onConnect: vi.fn(), onDisconnect: vi.fn(), onModeChange: vi.fn(), onUserTranscript: vi.fn(),
    onAgentResponseDelta: vi.fn(), onNotice: vi.fn(), onError: vi.fn() });
  const begin = (given = callbacks(), extra: Pick<FishSessionOptions, "signal" | "muted" | "watchMuted"> = {}) =>
    startFishAgentSession({ sessionToken: transport.session, clientTools: {}, clientToolTimeoutMs: 1, callbacks: given, ...extra });

  beforeEach(() => {
    saved.clear();
    vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value), removeItem: (key: string) => void saved.delete(key) });
    track = new FakeTrack();
    getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    start.mockClear();
    sdk.publishTrack.mockReset();
    // Like LiveKit's publishTrack, a raw track is wrapped first, so the wrapper sets its `enabled`.
    sdk.publishTrack.mockImplementation(async (given: unknown) => {
      if (!(given as { isLocal?: boolean }).isLocal) new livekit.LocalAudioTrack(given as FakeTrack);
      return {};
    });
    sdk.setMicMuted.mockClear();
    sdk.end.mockClear();
  });
  afterEach(() => { chooseMicrophone(""); vi.unstubAllGlobals(); });

  it("leaves the microphone to the SDK while none is chosen", async () => {
    await begin();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(start.mock.calls[0]![0]).not.toHaveProperty("microphone");
    expect(sdk.publishTrack).not.toHaveBeenCalled();
  });

  it("opens exactly the chosen microphone and hands it to the call", async () => {
    chooseMicrophone("usb-mic");
    await begin();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ deviceId: { exact: "usb-mic" } }) });
    expect(start.mock.calls[0]![0]).toMatchObject({ microphone: false });
    expect(sdk.publishTrack).toHaveBeenCalledWith(expect.objectContaining({ mediaStreamTrack: track, isMuted: false }), { source: "microphone" });
    expect(track.enabled).toBe(true);
    expect(sdk.setMicMuted).toHaveBeenCalledWith(false);
  });

  it("does not join while the chosen microphone is missing", async () => {
    chooseMicrophone("usb-mic");
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error("deviceId"), { name: "OverconstrainedError" }));
    const failure = await begin().catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "OverconstrainedError" });
    expect(chosenMicrophoneMissing(failure)).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });

  it("says so when the chosen microphone is unplugged, and opens no other", async () => {
    chooseMicrophone("usb-mic");
    const given = callbacks();
    await begin(given);
    track.dispatchEvent(new Event("ended"));
    expect(given.onNotice).toHaveBeenCalledWith(t("voice.microphone.lost"));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("releases the microphone when the call ends, before the session finishes ending", async () => {
    chooseMicrophone("usb-mic");
    const session = await begin();
    let finishEnding = () => {};
    sdk.end.mockImplementationOnce(() => new Promise<void>((resolve) => { finishEnding = resolve; }));
    const ending = session.end();
    expect(track.stop).toHaveBeenCalled();
    finishEnding();
    await ending;
    expect(sdk.end).toHaveBeenCalledTimes(1);
  });

  it("keeps the chosen microphone silent when the call was muted during startup", async () => {
    chooseMicrophone("usb-mic");
    let enabledWhenPublished: boolean | undefined;
    const publish = sdk.publishTrack.getMockImplementation()!;
    sdk.publishTrack.mockImplementationOnce(async (given: unknown) => {
      await publish(given);
      enabledWhenPublished = track.enabled;
      return {};
    });
    await begin(callbacks(), { muted: () => true });
    expect(enabledWhenPublished).toBe(false);
    expect(sdk.publishTrack).toHaveBeenCalledWith(expect.objectContaining({ isMuted: true }), { source: "microphone" });
    expect(sdk.setMicMuted).toHaveBeenCalledWith(true);
    expect(sdk.setMicMuted).not.toHaveBeenCalledWith(false);
  });

  it("silences the chosen microphone at once on a mute made while it is being handed over", async () => {
    chooseMicrophone("usb-mic");
    let muted = false;
    const listeners = new Set<(isMuted: boolean) => void>();
    let published!: () => void;
    sdk.publishTrack.mockImplementationOnce(() => new Promise((resolve) => { published = () => resolve({}); }));
    const starting = begin(callbacks(), { muted: () => muted, watchMuted: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } });
    await vi.waitFor(() => expect(sdk.publishTrack).toHaveBeenCalled());
    muted = true;
    for (const listener of listeners) listener(true);
    await vi.waitFor(() => expect(track.enabled).toBe(false));
    published();
    await starting;
    expect(listeners.size).toBe(0);
    expect(sdk.setMicMuted).toHaveBeenCalledWith(true);
    expect(sdk.setMicMuted).not.toHaveBeenCalledWith(false);
  });

  it("applies a mute pressed during the final SDK handoff before detaching the watcher", async () => {
    chooseMicrophone("usb-mic");
    let muted = false;
    const listeners = new Set<(value: boolean) => void>();
    let complete!: () => void;
    sdk.setMicMuted.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    const starting = begin(callbacks(), { muted: () => muted, watchMuted: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } });
    await vi.waitFor(() => expect(sdk.setMicMuted).toHaveBeenCalledWith(false));
    muted = true;
    for (const change of listeners) change(true);
    expect(track.enabled).toBe(false);
    complete();
    await starting;
    expect(sdk.setMicMuted).toHaveBeenLastCalledWith(true);
    expect(listeners.size).toBe(0);
  });

  it("does not unmute the session after a hang-up while the microphone is being handed over", async () => {
    chooseMicrophone("usb-mic");
    const hangUp = new AbortController();
    let published!: () => void;
    sdk.publishTrack.mockImplementationOnce(() => new Promise((resolve) => { published = () => resolve({}); }));
    const starting = begin(callbacks(), { signal: hangUp.signal });
    await vi.waitFor(() => expect(sdk.publishTrack).toHaveBeenCalled());
    hangUp.abort();
    expect(track.stop).toHaveBeenCalled();
    published();
    await starting;
    expect(sdk.setMicMuted).not.toHaveBeenCalled();
  });

  it("releases the chosen microphone at once on a hang-up during startup, and never hands it over", async () => {
    chooseMicrophone("usb-mic");
    let joined: () => void = () => {};
    start.mockImplementationOnce((async () => {
      await new Promise<void>((resolve) => { joined = resolve; });
      return { sendUserMessage: () => {}, setMicMuted: sdk.setMicMuted, end: sdk.end, getRoom: () => ({ localParticipant: { publishTrack: sdk.publishTrack } }) };
    }) as never);
    const hangUp = new AbortController();
    const starting = begin(callbacks(), { signal: hangUp.signal });
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    hangUp.abort();
    expect(track.stop).toHaveBeenCalled();
    joined();
    const session = await starting;
    expect(sdk.publishTrack).not.toHaveBeenCalled();
    expect(sdk.setMicMuted).not.toHaveBeenCalled();
    await session.end();
    expect(sdk.end).toHaveBeenCalledTimes(1);
  });

  it("says so when the chosen microphone is unplugged while the call is still starting", async () => {
    chooseMicrophone("usb-mic");
    const given = callbacks();
    let joined: () => void = () => {};
    start.mockImplementationOnce((async () => {
      await new Promise<void>((resolve) => { joined = resolve; });
      return { sendUserMessage: () => {}, setMicMuted: sdk.setMicMuted, end: sdk.end, getRoom: () => ({ localParticipant: { publishTrack: sdk.publishTrack } }) };
    }) as never);
    const starting = begin(given);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    track.dispatchEvent(new Event("ended"));
    expect(given.onNotice).toHaveBeenCalledWith(t("voice.microphone.lost"));
    joined();
    await starting;
  });

  it("leaves nothing open when the microphone can't be handed over", async () => {
    chooseMicrophone("usb-mic");
    sdk.publishTrack.mockRejectedValueOnce(new Error("publish failed"));
    await expect(begin()).rejects.toThrow("publish failed");
    expect(sdk.end).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalled();
  });
});
