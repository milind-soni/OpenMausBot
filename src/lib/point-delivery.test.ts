import { afterEach, beforeEach, expect, it, vi } from "vitest";
const request = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", () => ({ api: request }));
import { pointDelivery, sendPoint, type PointCapture } from "./point-chat";
const capture: PointCapture = { id: 1, app: "Notes", pick: { kind: "screen", what: "spot", display: { width: 100, height: 100 }, point: { x: 20, y: 30 } }, picture: { bytes: new Uint8Array([1]), url: "", width: 1, height: 1 } };
beforeEach(() => { request.mockReset(); });
afterEach(() => { vi.unstubAllGlobals(); });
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
it("uploads only the area around the selection when that is chosen, and says which area it is", async () => {
  const drawn: number[][] = [];
  vi.stubGlobal("createImageBitmap", async () => ({ width: 2880, height: 1800, close() {} }));
  vi.stubGlobal("document", { createElement: () => ({
    width: 0, height: 0,
    getContext: () => ({ drawImage: (_image: unknown, ...rect: number[]) => { drawn.push(rect); } }),
    toBlob: (done: (blob: Blob) => void) => done(new Blob([new Uint8Array([9, 9])])),
  }) });
  request.mockResolvedValue({ path: "image.jpg", mime: "image/jpeg", bytes: 2 });
  const pick: PointCapture["pick"] = { kind: "screen", what: "spot", display: { width: 1440, height: 900 }, point: { x: 360, y: 350 } };
  await sendPoint({ botId: "bot", threadId: "thread" }, "ask", [{ ...capture, pick, wholeScreen: false }], pointDelivery());
  expect(drawn).toEqual([[520, 500, 400, 400, 0, 0, 400, 400]]);
  const upload = request.mock.calls.find(([path]) => path.startsWith("/api/attachments"))!;
  expect([...(upload[1].body as Uint8Array)]).toEqual([9, 9]);
  const message = JSON.parse(request.mock.calls.find(([path]) => path.endsWith("/messages"))![1].body);
  expect(message.pointed[0].pictureRect).toEqual({ x: 260, y: 250, width: 200, height: 200 });
});

it.each([true, false])("paired capture never uses the renderer's upload or send route (approved %s)", async approved => {
  const thread = { botId: "ada", threadId: "task" };
  const send = vi.fn(async () => approved);
  const cancel = vi.fn();
  const result = sendPoint(thread, "ask", [capture], pointDelivery(), null, { scope: "device-a", send, cancel });
  if (approved) await result;
  else await expect(result).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ ...thread, text: "ask", pictures: [capture.picture!.bytes],
    pointed: [{ ...capture.pick, picture: "Notes-1.jpg" }] }));
  expect(cancel).not.toHaveBeenCalled();
});

it("revokes a paired draft when the recipient disappears during confirmation", async () => {
  const delivery = pointDelivery();
  const cancel = vi.fn();
  const send = async () => { delivery.abort.abort(); return true; };
  await expect(sendPoint({ botId: "ada", threadId: "task" }, "ask", [capture], delivery, null, { scope: "device-a", send, cancel })).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
});
