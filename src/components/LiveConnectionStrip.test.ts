// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ noteRefusedRequest: vi.fn() }));
vi.mock("@/lib/session-ended", () => ({ noteRefusedRequest: session.noteRefusedRequest }));

import { LiveConnectionStrip, RECONNECTING_AFTER_MS, CONNECTION_HELP_AFTER_MS } from "./LiveConnectionStrip";
import { t } from "@/lib/i18n";
import { markCloudAsleep, resetCloudPowerForTests } from "@/lib/cloud-power";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  session.noteRefusedRequest.mockClear();
  at("https://office.example/");
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  resetCloudPowerForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const at = (url: string) => (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
const draw = (connected: boolean, hydrated = true, brief = false) => act(() => root.render(createElement(LiveConnectionStrip, { connected, hydrated, brief })));

it("says the app is reconnecting once the live stream has been down for a moment, and goes when it is back", async () => {
  draw(false);
  expect(container.textContent).toBe("");
  await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECTING_AFTER_MS); });
  expect(container.textContent).toContain(t("liveConnection.reconnecting"));
  draw(true);
  expect(container.textContent).toBe("");
});

it("says the device is offline at once", () => {
  draw(true);
  act(() => { window.dispatchEvent(new Event("offline")); });
  expect(container.textContent).toContain(t("liveConnection.offline"));
  act(() => { window.dispatchEvent(new Event("online")); });
  expect(container.textContent).toBe("");
});

it.each([true, false])("offers help and a retry after a prolonged connection failure (hydrated: %s)", async (hydrated) => {
  draw(false, hydrated);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS - 1); });
  expect(container.querySelector("button")).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(container.textContent).toContain(t("liveConnection.help"));
  const retry = container.querySelector("button")!;
  expect(retry.textContent).toBe(t("liveConnection.retry"));
  const sent = vi.spyOn(window, "dispatchEvent");
  act(() => retry.click());
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: "omb:retry-live-events" }));
  draw(true, hydrated);
  expect(container.textContent).toBe("");
  draw(false, hydrated);
  expect(container.querySelector("button")).toBeNull();
});

it("says each of them in a few words where the strip is one line high", async () => {
  draw(false, true, true);
  await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECTING_AFTER_MS); });
  expect(container.textContent).toBe("Reconnecting…");
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(container.textContent).toBe("Still can't connect.Try again");
  act(() => { window.dispatchEvent(new Event("offline")); });
  expect(container.textContent).toBe("You're offline.");
  act(() => { window.dispatchEvent(new Event("online")); });
});

it("does not offer a network retry while offline or while a Cloud is asleep", async () => {
  draw(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  act(() => { window.dispatchEvent(new Event("offline")); });
  expect(container.textContent).toBe(t("liveConnection.offline"));
  expect(container.querySelector("button")).toBeNull();
  act(() => { window.dispatchEvent(new Event("online")); markCloudAsleep(); });
  expect(container.textContent).toBe("");
});

it("asks whether the sign-in ended once the stream is late, so a refused stream can show the pairing page", async () => {
  draw(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECTING_AFTER_MS); });
  expect(session.noteRefusedRequest).toHaveBeenCalledOnce();
  draw(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(session.noteRefusedRequest).toHaveBeenCalledOnce();
});

it("asks again when the help text appears, in case the first probe could not reach the server", async () => {
  draw(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(session.noteRefusedRequest).toHaveBeenCalledTimes(2);
});

it("never asks an offline device or a sleeping Cloud", async () => {
  draw(false);
  act(() => { window.dispatchEvent(new Event("offline")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(session.noteRefusedRequest).not.toHaveBeenCalled();
  act(() => { window.dispatchEvent(new Event("online")); markCloudAsleep(); });
  draw(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(session.noteRefusedRequest).not.toHaveBeenCalled();
});

it("a stream that never answers during the first load is reported within 4 s of the chats, and after 20 s without them", async () => {
  draw(false, false);
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(container.textContent).toBe("");
  draw(false, true);
  await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECTING_AFTER_MS - 1); });
  expect(container.textContent).toBe("");
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(container.textContent).toContain(t("liveConnection.reconnecting"));
  act(() => root.unmount());
  root = createRoot(container);
  draw(false, false);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(container.textContent).toContain(t("liveConnection.help"));
});

it("says nothing when the page reads the stream's answer only after drawing the first chats", async () => {
  draw(false, false);
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  draw(false, true);
  expect(container.textContent).toBe("");
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(container.textContent).toBe("");
  draw(true, true);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(container.textContent).toBe("");
});

it("counts a drop after the first load from the drop itself", async () => {
  draw(false, false);
  draw(true, true);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  draw(false, true);
  await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECTING_AFTER_MS); });
  expect(container.textContent).toContain(t("liveConnection.reconnecting"));
});

it("cancels delayed help when an initial connection recovers", async () => {
  draw(false, false);
  await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECTING_AFTER_MS); });
  expect(container.textContent).toBe("");
  draw(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECTION_HELP_AFTER_MS); });
  expect(container.textContent).toBe("");
});

it("a page whose server is on this computer never says it is offline, and still says when its stream is down", async () => {
  at("http://127.0.0.1:8799/");
  vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
  draw(true);
  expect(container.textContent).toBe("");
  act(() => { window.dispatchEvent(new Event("offline")); });
  expect(container.textContent).toBe("");
  draw(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECTING_AFTER_MS); });
  expect(container.textContent).toContain(t("liveConnection.reconnecting"));
});
