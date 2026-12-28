import { describe, expect, it } from "vitest";
import { createContextRoom, createTextTrimTracker, estimateTokens, replyRoom } from "./chat-context-room.ts";
import { rememberTextHistoryTrim, reuseTextHistoryTrim } from "./chat-size-limit.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";

const history: OpenAIChatMessage[] = [
  { role: "system", content: "Rules" },
  { role: "user", content: "Earlier note" },
  { role: "assistant", content: "Recorded earlier note" },
  { role: "user", content: "Later note" },
  { role: "assistant", content: "Recorded later note" },
];
const note: OpenAIChatMessage = { role: "assistant", content: "[2 earlier messages omitted to fit the provider's size limit; full history remains in the app.]" };
const trimmed = [history[0]!, note, ...history.slice(3)];
const request: OpenAIChatMessage = { role: "user", content: "Another note" };
const key = "same-model-window-schema";

describe("remembered text history cut", () => {
  it("keeps metadata only and restores the same cut for an exact append-only history", () => {
    const record = rememberTextHistoryTrim(history, trimmed, key)!;
    expect(record).toEqual({ key, messages: history.length, digest: expect.any(String), dropped: 2 });
    expect(JSON.stringify(record)).not.toContain("note");
    expect(reuseTextHistoryTrim([...history, request], record, key)).toEqual([...trimmed, request]);
  });

  it("does not reuse a cut after a model, scope, earlier text, or previous response change", () => {
    const record = rememberTextHistoryTrim(history, trimmed, key)!;
    expect(reuseTextHistoryTrim([...history, request], record, "other-model-window-schema")).toBeUndefined();
    expect(reuseTextHistoryTrim(history, record, key)).toBeUndefined();
    expect(reuseTextHistoryTrim([...history.slice(0, 1), ...history.slice(3), request], record, key)).toBeUndefined();
    for (const index of [0, 1, history.length - 1]) {
      const edited = [...history, request];
      edited[index] = { ...edited[index]!, content: "edited" };
      expect(reuseTextHistoryTrim(edited, record, key)).toBeUndefined();
    }
  });

  it("does not infer a text cut from tool, image, or reasoning replay", () => {
    const record = rememberTextHistoryTrim(history, trimmed, key)!;
    const different: OpenAIChatMessage[] = [
      { role: "tool", tool_call_id: "fixture", content: "Fixture" },
      { role: "user", content: [{ type: "text", text: "Attachment" }] },
      { role: "assistant", content: "A note", reasoning_content: "Fixture" },
      note,
    ];
    for (const message of different) {
      const before = [...history, message];
      expect(rememberTextHistoryTrim(before, [...trimmed, message], key)).toBeUndefined();
      expect(reuseTextHistoryTrim(before, record, key)).toBeUndefined();
    }
    expect(rememberTextHistoryTrim(history, [history[0]!, note, history[1]!, history[4]!], key)).toBeUndefined();
  });

  it("does not use the old cut if the full offered history already fits", () => {
    const record = rememberTextHistoryTrim(history, trimmed, key)!;
    const messages = [...history, request];
    const cut = reuseTextHistoryTrim(messages, record, key)!;
    expect(createContextRoom(() => 4096, request).fit(messages, [], cut)).toBeNull();
    expect(messages).toEqual([...history, request]);
  });

  it("takes a fresh cut if appending to the old cut no longer leaves room", () => {
    const window = 4096;
    const before: OpenAIChatMessage[] = [history[0]!, ...Array.from({ length: 12 }, (_, index): OpenAIChatMessage =>
      ({ role: index % 2 ? "assistant" : "user", content: `Note ${index} ${"word ".repeat(350)}` })), request];
    const after = [...before];
    expect(createContextRoom(() => window, request).fit(after, [])).not.toBeNull();
    const answer: OpenAIChatMessage = { role: "assistant", content: "Done." };
    const record = rememberTextHistoryTrim([...before, answer], [...after, answer], key)!;
    const latest: OpenAIChatMessage = { role: "user", content: "word ".repeat(1400) };
    const next = [...before, answer, latest];
    const cut = reuseTextHistoryTrim(next, record, key)!;
    expect(estimateTokens(cut)).toBeGreaterThan(window - replyRoom(window));
    expect(createContextRoom(() => window, latest).fit(next, [], cut)).not.toBeNull();
    expect(estimateTokens(next)).toBeLessThanOrEqual(window - replyRoom(window));
    expect(next).not.toEqual(cut);
    expect(next.at(-1)).toBe(latest);
  });

  it("never keeps a trim from an ephemeral or a second model-request attempt", () => {
    const longHistory: OpenAIChatMessage[] = [history[0]!, ...Array.from({ length: 12 }, (_, index): OpenAIChatMessage =>
      ({ role: index % 2 ? "assistant" : "user", content: "word ".repeat(500) })), request];
    const tail: OpenAIChatMessage[] = [{ role: "assistant", content: "Done." }];
    const source = [...longHistory];
    const tracker = createTextTrimTracker(true);
    expect(tracker.fit(createContextRoom(() => 4096, request), source, request, [], ["fixture", 4096])).not.toBeNull();
    expect(tracker.remember([...source, ...tail], tail, ["Done."])).toBeUndefined();
    const attempted = createTextTrimTracker(false);
    const source2 = [...longHistory];
    const room = createContextRoom(() => 4096, request);
    expect(attempted.fit(room, source2, request, [], ["fixture", 4096])).not.toBeNull();
    expect(attempted.remember([...source2, ...tail], tail, ["Done."])).toBeDefined();
    attempted.fit(room, source2, request, [], ["fixture", 4096]);
    expect(attempted.remember([...source2, ...tail], tail, ["Done."])).toBeUndefined();
  });
});
