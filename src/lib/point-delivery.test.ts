import { beforeEach, expect, it, vi } from "vitest";
const request = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", () => ({ api: request }));
import { pointDelivery, sendPoint, type PointCapture } from "./point-chat";
const capture: PointCapture = { id: 1, app: "Notes", pick: { kind: "screen", what: "spot", display: { width: 100, height: 100 }, point: { x: 20, y: 30 } }, picture: { bytes: new Uint8Array([1]), url: "", width: 1, height: 1 } };
beforeEach(() => { request.mockReset(); });
it("reuses an upload ID after a lost upload response, and a successful upload receipt after a lost send response", async () => {
  let uploads = 0, sends = 0;
  request.mockImplementation((path: string) => {
    if (path.startsWith("/api/attachments")) return ++uploads === 1 ? Promise.reject(new Error("upload response lost")) : Promise.resolve({ path: "image.jpg", mime: "image/jpeg", bytes: 1 });
    return ++sends === 1 ? Promise.reject(new Error("message response lost")) : Promise.resolve({});
  });
  const delivery = pointDelivery(), thread = { botId: "bot", threadId: "thread" };
  await expect(sendPoint(thread, "ask", [capture], delivery)).rejects.toThrow("upload response lost");
  await expect(sendPoint(thread, "ask", [capture], delivery)).rejects.toThrow("message response lost");
  await sendPoint(thread, "ask", [capture], delivery);
  const pictures = request.mock.calls.filter(([path]) => path.startsWith("/api/attachments"));
  expect(pictures).toHaveLength(2); expect(pictures[0]![0]).toBe(pictures[1]![0]);
  const messages = request.mock.calls.filter(([path]) => path.endsWith("/messages"));
  expect(messages[0]![1].body).toBe(messages[1]![1].body);
});
it("does not commit a message when the popup closes during upload", async () => {
  const delivery = pointDelivery();
  request.mockImplementation(async () => { delivery.abort.abort(); return { path: "image.jpg", mime: "image/jpeg", bytes: 1 }; });
  await expect(sendPoint({ botId: "bot", threadId: "thread" }, "ask", [capture], delivery)).rejects.toThrow();
  expect(request.mock.calls.some(([path]) => path.endsWith("/messages"))).toBe(false);
});
