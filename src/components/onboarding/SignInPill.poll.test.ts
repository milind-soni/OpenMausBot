// @vitest-environment happy-dom
// The pill's status poll: a dead server or network slows the poll and then says so, instead of spinning forever.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({
  responses: [] as Array<{ ok?: boolean; body?: unknown; hang?: boolean; status?: number; message?: string }>,
  state: {} as { claudeSignIn?: "terminal" | "in-app" },
  refreshInstances: vi.fn(async () => {}),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({ state: fixture.state, refreshInstances: fixture.refreshInstances, refreshModels: vi.fn() }),
    api: vi.fn(async (url: string, init?: { timeoutMs?: number }) => {
      const entry = fixture.responses.shift();
      if (!entry) throw new Error(`unexpected call ${url}`);
      if (entry.hang) {
        return new Promise((_, reject) => {
          setTimeout(() => reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" })), init?.timeoutMs ?? 0);
        });
      }
      if (entry.status) throw new original.ApiError(entry.message ?? "gone", entry.status);
      if (!entry.ok) throw new Error("server unreachable");
      return entry.body;
    }),
  };
});
vi.mock("@/lib/app-links", () => ({ openExternalLink: vi.fn(async () => {}) }));
vi.mock("@/lib/product-events", () => ({ engineSignedIn: vi.fn() }));
vi.mock("@/components/ClaudeSignIn", async () => {
  const { useStoreSelector } = await import("@/state/store-select");
  const { claudeSignInWay } = await import("@/lib/claude-sign-in");
  return { claudeSignInLink: () => null, useClaudeSignInWay: () => useStoreSelector((state) => claudeSignInWay(state.claudeSignIn)) };
});

import { api } from "@/state/store";
import { useSignInPill } from "./SignInPill";

const instance = {
  instanceId: "kimi-1",
  driverKind: "kimiAgent",
  displayName: "Kimi",
  authentication: { method: "device_code" },
  snapshot: { state: "available", authenticated: false },
} as never as InstanceInfo;

let root: Root;
let container: HTMLDivElement;
const probe = { pill: undefined as ReturnType<typeof useSignInPill> | undefined };
function Probe({ instance }: { instance: InstanceInfo | undefined }) {
  probe.pill = useSignInPill(instance);
  return createElement("div", null, probe.pill.slot.kind);
}
const render = (shown: InstanceInfo = instance) => flushSync(() => root.render(createElement(Probe, { instance: shown })));
/** Let React commit the state a poll callback just set before the test reads it. */
const settle = async () => {
  for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(0);
};
const calls = () => vi.mocked(api).mock.calls as unknown as string[][];

beforeEach(() => {
  vi.useFakeTimers();
  fixture.responses = [];
  fixture.state = {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  flushSync(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("the sign-in pill's status poll", () => {
  it("keeps a waiting sign-in alive at its own pace while the server answers", async () => {
    fixture.responses = [
      { ok: true, body: { auth: { phase: "waiting", flowId: "f1" } } },
      { ok: true, body: { auth: { phase: "waiting", flowId: "f1" } } },
    ];
    render();
    await probe.pill!.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls().filter((c) => c[0].includes("/auth/status")).length).toBe(2);
    expect(probe.pill!.slot.kind).toBe("waiting");
  });

  it("slows down when the server stops answering, and gives up with the pill's own words", async () => {
    fixture.responses = [
      { ok: true, body: { auth: { phase: "waiting", flowId: "f1" } } },
      { ok: false }, { ok: false }, { ok: false },
    ];
    render();
    await probe.pill!.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.pill!.slot.kind).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.advanceTimersByTimeAsync(8_000);
    await settle();
    const status = calls().filter((c) => c[0].includes("/auth/status")).length;
    expect(status).toBe(3);
    expect(probe.pill!.slot.kind).toBe("start");
    expect(probe.pill!.error).toBe("Lost touch with the server during sign-in. Check the connection and start again.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await calls()).filter((c) => c[0].includes("/auth/status")).length).toBe(3);
  });

  it("counts a request that never came back as a miss, through its own deadline", async () => {
    fixture.responses = [
      { ok: true, body: { auth: { phase: "waiting", flowId: "f1" } } },
      { hang: true }, { hang: true }, { hang: true },
    ];
    render();
    await probe.pill!.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000 + 10_000);
    await vi.advanceTimersByTimeAsync(4_000 + 10_000);
    await vi.advanceTimersByTimeAsync(8_000 + 10_000);
    await settle();
    expect(calls().filter((c) => c[0].includes("/auth/status")).length).toBe(3);
    expect(probe.pill!.slot.kind).toBe("start");
    expect(probe.pill!.error).toBe("Lost touch with the server during sign-in. Check the connection and start again.");
  });

  it("says what the server said when the sign-in is really gone, without retrying", async () => {
    fixture.responses = [
      { ok: true, body: { auth: { phase: "waiting", flowId: "f1" } } },
      { status: 404, message: "This sign-in flow is gone." },
    ];
    render();
    await probe.pill!.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(probe.pill!.slot.kind).toBe("start");
    expect(probe.pill!.error).toBe("This sign-in flow is gone.");
    expect(calls().filter((c) => c[0].includes("/auth/status")).length).toBe(1);
  });

  it("neither counts nor reschedules a request the cleanup aborted", async () => {
    fixture.responses = [
      { ok: true, body: { auth: { phase: "waiting", flowId: "f1" } } },
      { hang: true },
    ];
    render();
    await probe.pill!.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls().filter((c) => c[0].includes("/auth/status")).length).toBe(1);
    flushSync(() => root.unmount());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls().filter((c) => c[0].includes("/auth/status")).length).toBe(1);
  });

  it("recovers the poll after one miss once the server is back", async () => {
    fixture.responses = [
      { ok: true, body: { auth: { phase: "waiting", flowId: "f1" } } },
      { ok: false },
      { ok: true, body: { auth: { phase: "succeeded", flowId: "f1" } } },
    ];
    render();
    await probe.pill!.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(probe.pill!.slot.kind).toBe("start");
    expect(probe.pill!.error).toBeNull();
  });
});

describe("the pill at the computer itself", () => {
  const claude = (authenticated: boolean) => ({
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
    snapshot: { state: "available", authenticated }, models: { default: "", options: [] },
  }) as never as InstanceInfo;

  it("uses the provider’s code flow if the local terminal fails to open", async () => {
    fixture.state = { claudeSignIn: "terminal" };
    fixture.responses = [{ status: 500 }, { ok: true, body: { auth: { phase: "waiting", flowId: "one" } } }];
    render({ ...claude(false), authentication: { method: "paste-code" } } as InstanceInfo);
    await probe.pill!.start();
    await settle();
    expect(calls().map(([path]) => path)).toEqual(["/api/instances/claude/auth/terminal", "/api/instances/claude/auth/start"]);
    expect(probe.pill!.slot.kind).toBe("paste");
  });

  it("opens Terminal, waits for the account to show up, and never takes a code", async () => {
    fixture.state = { claudeSignIn: "terminal" };
    fixture.responses = [{ ok: true, body: { ok: true } }, { ok: true, body: { signedIn: true } }];
    render(claude(false));
    await probe.pill!.start();
    await settle();
    expect(calls()[0]).toEqual(["/api/instances/claude/auth/terminal", { method: "POST", body: "{}" }]);
    expect(probe.pill!.slot.kind).toBe("terminal");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls()[1]![0]).toBe("/api/instances/claude/auth/terminal");
    expect(fixture.refreshInstances).toHaveBeenCalled();
    render(claude(true));
    await settle();
    expect(probe.pill!.slot.kind).toBe("start");
    expect(calls().some(([path]) => path.includes("/auth/start") || path.includes("/auth/complete"))).toBe(false);
  });
});
