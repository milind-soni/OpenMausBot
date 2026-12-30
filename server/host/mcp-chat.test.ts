import { afterEach, expect, it, vi } from "vitest";
import { createMcpChat, type McpChatDeps } from "./mcp-chat.ts";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("answers a card whose test runs on once, also when the change then fails", async () => {
  vi.useFakeTimers();
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const card = { requestId: "r1", mcpRequest: { name: "notes" } };
  const chat = createMcpChat({ store: { messagesFor: () => [{ card }] }, threadLanguage: () => "en" } as unknown as McpChatDeps);
  vi.spyOn(chat.mcpRequests, "respond").mockImplementation(() => new Promise((_resolve, reject) => { setTimeout(reject, 45_000, new Error("disk full")); }));
  const sent: string[] = [];
  const res = {
    writeHead() { if (sent.length) throw new Error("ERR_HTTP_HEADERS_SENT"); },
    end(body: string) { sent.push(body); },
  };

  const answered = chat.resolveAndSendMcp(res as never, { botId: "b1", threadId: "t1", requestId: "r1", behavior: "allow" }, true);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(sent.map((body) => JSON.parse(body))).toEqual([{ ok: true, pending: true, notice: expect.stringContaining("notes is still being tested") }]);

  await vi.advanceTimersByTimeAsync(45_000);
  await expect(answered).resolves.toBe(true);
  expect(sent).toHaveLength(1);
  expect(warned).toHaveBeenCalledWith(expect.stringContaining("disk full"));
});
