import { deliverDirect } from "./direct-send.ts";
import { expect, it, vi } from "vitest";
import { captureSpeechTarget } from "./direct-speech.ts";

function fixture(busy = true) {
  const request = { generation: "one", stopped: false };
  const state = { busy, request: busy ? request : undefined, turn: busy ? "first" : undefined };
  const allowed = vi.fn(() => true);
  const target = captureSpeechTarget(() => state, allowed);
  return { state, request, allowed, target };
}

it("allows immediate delivery to the same live turn", () => {
  const { target } = fixture();
  expect(target.check()).toBe("steer");
});

it("allows immediate start only while idle", () => {
  const { state, target } = fixture(false);
  expect(target.check()).toBe("start");
  state.busy = true;
  expect(() => target.check()).toThrow("speech");
});

it.each(["request", "turn", "generation", "stop", "settled", "consent"])("drops speech on %s change during discovery", change => {
  const { state, request, allowed, target } = fixture();
  if (change === "request") state.request = { ...request };
  if (change === "turn") state.turn = "second";
  if (change === "generation") request.generation = "two";
  if (change === "stop") request.stopped = true;
  if (change === "settled") state.busy = false;
  if (change === "consent") allowed.mockReturnValue(false);
  expect(() => target.check()).toThrow("speech");
});

it("drops idle speech when a whole turn ran during discovery", () => {
  const state: { busy: boolean; dispatched?: string } = { busy: false, dispatched: "earlier" };
  const target = captureSpeechTarget(() => state, () => true);
  state.dispatched = "later";
  expect(() => target.check()).toThrow("speech");
});

it("does not mistake a starting task for a steerable turn", () => {
  expect(() => captureSpeechTarget(() => ({ busy: true }), () => true).check()).toThrow("speech");
});

it.each(["threadBusy", "atCapacity", "groupTurn", "parksBehindCoordination"])("refuses immediate speech instead of queuing for %s", async reason => {
  const host = { state: { [reason]: true }, prompt: vi.fn(), why: vi.fn(), start: vi.fn() };
  await expect(deliverDirect(host, { botId: "bot", threadId: "chat", text: "hello" }, true)).rejects.toMatchObject({ code: "speech_busy" });
  expect(host.prompt).not.toHaveBeenCalled();
  expect(host.start).not.toHaveBeenCalled();
});
