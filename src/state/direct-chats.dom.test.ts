// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const wire = vi.hoisted(() => ({ api: vi.fn(), frame: null as null | ((frame: { kind: string }) => void) }));
vi.mock("./api", () => ({ api: wire.api }));
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: ({ onFrame }: { onFrame: (frame: { kind: string }) => void }) => { wire.frame = onFrame; return () => { wire.frame = null; }; } }));

const { DIRECT_PATH, useDirectChats, useDirectChatsLoader } = await import("./direct-chats");

let host: HTMLDivElement, root: Root;
function Probe({ on }: { on: boolean }) {
  useDirectChatsLoader(on);
  return useDirectChats().map((chat) => chat.email).join();
}
const draw = (on: boolean) => act(async () => root.render(createElement(Probe, { on })));
const answer = (...emails: string[]) => ({ chats: emails.map((email) => ({ email, at: 1, unread: false })) });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wire.api.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await draw(false);
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("asks nothing until it is on, and forgets what it held when it is off again", async () => {
  await draw(false);
  expect(wire.api).not.toHaveBeenCalled();
  wire.api.mockResolvedValue(answer("bob"));
  await draw(true);
  expect(wire.api).toHaveBeenCalledWith(DIRECT_PATH, { background: true });
  expect(host.textContent).toBe("bob");
  await draw(false);
  expect(host.textContent).toBe("");
});

it("reads again on a new message, keeps the list when that fails, and takes only the newest answer", async () => {
  wire.api.mockResolvedValue(answer("bob"));
  await draw(true);
  wire.api.mockRejectedValueOnce(new Error("offline"));
  await act(async () => wire.frame!({ kind: "team.direct" }));
  expect(host.textContent).toBe("bob");
  let late!: (value: unknown) => void;
  wire.api.mockReturnValueOnce(new Promise((resolve) => { late = resolve; })).mockResolvedValueOnce(answer("cara", "bob"));
  await act(async () => { wire.frame!({ kind: "team.direct" }); wire.frame!({ kind: "team.direct" }); });
  await act(async () => late(answer("stale")));
  expect(host.textContent).toBe("cara,bob");
  const reads = wire.api.mock.calls.length;
  await act(async () => wire.frame!({ kind: "bot.patched" }));
  expect(wire.api).toHaveBeenCalledTimes(reads);
});
