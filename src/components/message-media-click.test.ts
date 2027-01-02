import { afterEach, expect, it, vi } from "vitest";
import { openMediaCopy } from "./message-media-click";

const request = vi.hoisted(() => vi.fn());
vi.mock("./AttachmentPreview", () => ({ requestMessageFile: request }));
const message = { threadId: "t", messageId: "m" };
const click = { currentTarget: { isConnected: true }, isTrusted: true, button: 0, detail: 1, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false };
const route = "/api/threads/t/messages/m/file?media=" + "a".repeat(43);
const link = (url: string) => Response.json({ url }, { headers: { "x-openmausbot-media": "1" } });
afterEach(() => { vi.unstubAllGlobals(); request.mockReset(); });

it("leaves remote, modified, synthetic, keyboard and unsupported clicks alone", async () => {
  const openMessageMedia = vi.fn();
  const ogb = { platform: "darwin", openMessageMedia, remoteClient: { active: false } };
  vi.stubGlobal("window", { ogb });
  for (const change of [{ isTrusted: false }, { button: 1 }, { detail: 0 }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { metaKey: true }]) {
    expect(await openMediaCopy({ ...click, ...change }, "x.png", message)).toBe(false);
  }
  expect(await openMediaCopy(click, "x.svg", message)).toBe(false);
  expect(await openMediaCopy(click, "x.png", { ...message, threadId: "cloud:t" })).toBe(false);
  ogb.remoteClient.active = true;
  expect(await openMediaCopy(click, "x.png", message)).toBe(false);
  expect(openMessageMedia).not.toHaveBeenCalled();
});

it("asks only after opt-in and forwards only the exact message grant", async () => {
  const openMessageMedia = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  vi.stubGlobal("window", { ogb: { platform: "darwin", openMessageMedia } });
  expect(await openMediaCopy(click, "x.png", message)).toBe(false);
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(link(route + "&path=x")).mockResolvedValueOnce(link(route));
  expect(await openMediaCopy(click, "x.png", message)).toBe(false);
  expect(await openMediaCopy(click, "x.png", message)).toBe(true);
  expect(openMessageMedia.mock.calls).toEqual([[], [], [], [route]]);
});

it("drops a grant arriving after the link leaves the chat", async () => {
  const openMessageMedia = vi.fn().mockResolvedValue(true);
  vi.stubGlobal("window", { ogb: { platform: "darwin", openMessageMedia } });
  const target = { isConnected: true };
  request.mockImplementationOnce(async () => {
    target.isConnected = false;
    return link(route);
  });
  expect(await openMediaCopy({ ...click, currentTarget: target }, "x.png", message)).toBe(false);
  expect(openMessageMedia.mock.calls).toEqual([[]]);
});
