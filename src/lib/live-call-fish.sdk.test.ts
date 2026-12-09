import { describe, expect, it, vi } from "vitest";
import type { LiveFishTransport } from "../../shared/wire";
import { FishCall, type FishSessionOptions, startFishAgentSession } from "./live-call-fish";

// The event names `@fishaudio/agent-client` 1.0.0 accepts as `on<Event>` callbacks; it does not export them at runtime.
const FISH_EVENTS = ["connect", "disconnect", "statusChange", "modeChange", "userTranscript", "agentResponseDelta",
  "agentResponse", "message", "toolCallStarted", "toolCallCompleted", "toolCallFailed", "error"];

const start = vi.hoisted(() => vi.fn(async (_options: { callbacks?: Record<string, unknown> }) => ({
  sendUserMessage: () => {}, setMicMuted: async () => {}, end: async () => {},
})));
vi.mock("@fishaudio/agent-client", () => ({ AgentSession: { start } }));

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
