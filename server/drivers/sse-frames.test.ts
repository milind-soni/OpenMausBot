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

it.each(["\n", "\r\n", "\r"])("gives out each %j-terminated data line at once when a stream never sends a blank line", (newline) => {
  const frames = new SseFrames(1_000);
  expect(frames.push(`data: {"n":1}${newline}`)).toEqual(['data: {"n":1}']);
  expect(frames.push(`: keepalive${newline}event: message${newline}data: {"n":2}${newline}`))
    .toEqual([': keepalive\nevent: message\ndata: {"n":2}']);
  expect(frames.push(`data:${newline}data: {"n":3}${newline}`)).toEqual(['data: {"n":3}']);
  expect(frames.push(`data: [DONE]${newline}`)).toEqual(["data: [DONE]"]);
  expect(frames.tail).toBe("");
});

it("gives out a line that cannot open a JSON value at once", () => {
  expect(new SseFrames(100).push("data: ping\n")).toEqual(["data: ping"]);
});

it("keeps a multi-line value whole even when one of its lines is JSON by itself", () => {
  const frames = new SseFrames(1_000);
  expect(frames.push('data: [\ndata: {"a":1},\ndata: {"b":2}\n')).toEqual([]);
  expect(frames.push("data: ]\n").map(sseFrameData)).toEqual(['[\n{"a":1},\n{"b":2}\n]']);
});

it("takes data lines one at a time when they do not join into one JSON value", () => {
  const atBlank = new SseFrames(1_000);
  expect(atBlank.push('data: {"cut\ndata: {"n":2}\n\n')).toEqual(['data: {"cut', 'data: {"n":2}']);
  const atDone = new SseFrames(1_000);
  expect(atDone.push('data: {"cut\ndata: [DONE]\n')).toEqual(['data: {"cut', "data: [DONE]"]);
  const atEnd = new SseFrames(1_000);
  expect(atEnd.push('data: {"cut\ndata: {"n":2')).toEqual([]);
  expect(atEnd.end()).toEqual(['data: {"cut', 'data: {"n":2']);
});

it("gives out an error line at once on a stream left open", () => {
  const frames = new SseFrames(1_000);
  expect(frames.push('error: {"code":429,"message":"busy"}\n')).toEqual(['error: {"code":429,"message":"busy"}']);
  expect(frames.tail).toBe("");
});

it("refuses an event over the limit even when its last line completes it in the same read", () => {
  const frames = new SseFrames(20);
  expect(() => frames.push(`data: {"text":"${"x".repeat(40)}"}\n`)).toThrow("provider stream frame exceeded the size limit");
});
