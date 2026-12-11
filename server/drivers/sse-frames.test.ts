import { expect, it } from "vitest";
import { SseFrames, sseFrameData } from "./sse-frames.ts";

it.each(["\n", "\r\n", "\r"])("keeps multiline events whole across single-byte reads with %j framing", (newline) => {
  const input = "\ufeff: keepalive" + newline + "event: message" + newline + "data: {" + newline
    + 'data:"text":"世界🐭"}' + newline.repeat(2) + "data: [DONE]" + newline.repeat(2);
  const decoder = new TextDecoder(), frames = new SseFrames(1_000);
  const values: string[] = [];
  for (const byte of new TextEncoder().encode(input)) {
    for (const frame of frames.push(decoder.decode(Uint8Array.of(byte), { stream: true }))) {
      const data = sseFrameData(frame);
      if (data !== undefined) values.push(data);
    }
  }
  expect(values.map(value => value === "[DONE]" ? value : JSON.parse(value))).toEqual([{ text: "世界🐭" }, "[DONE]"]);
  expect(frames.tail).toBe("");
});

it("retains the final event for the caller's existing EOF policy", () => {
  const frames = new SseFrames(100);
  expect(frames.push("data: {\r\n")).toEqual([]);
  expect(frames.push('data:"done":true}')).toEqual([]);
  expect(JSON.parse(sseFrameData(frames.tail)!)).toEqual({ done: true });
});

it("bounds unfinished multiline events across reads", () => {
  const frames = new SseFrames(20);
  expect(frames.push("data: {\ndata: ")).toEqual([]);
  expect(() => frames.push("longer than the remaining budget")).toThrow("provider stream frame exceeded the size limit");
});

it("ignores metadata and keeps empty data fields within an event", () => {
  expect(sseFrameData(": keepalive\nevent: message\nid: 1")).toBeUndefined();
  expect(sseFrameData('data: {\ndata\ndata: "ok": true\ndata: }')).toBe('{\n\n"ok": true\n}');
});
