import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK, redactSecretsInText } from "../redact.ts";
import { redactRuntimeEvent } from "./event-redaction.ts";
import { formatCompletedReply, publicReplyEvent, savedReplyText, wantsJsonOnly } from "./public-reply.ts";

const words = (delta: string): RuntimeEvent =>
  ({ eventId: "e1", provider: "fake", threadId: "t", createdAt: "", turnId: "turn-1", itemId: "turn-1:m1", type: "content.delta", streamKind: "assistant_text", delta }) as RuntimeEvent;

describe("a reply as it goes out", () => {
  it("carries a finished reply's text as its saved message holds it, and the bus's own copy is untouched", () => {
    const text = "Done. <openmaus-goal>{\"status\":\"done\"}</openmaus-goal> Key sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
    const completed = { ...words(""), type: "item.completed", itemType: "assistant_text", text } as RuntimeEvent;
    const sent = publicReplyEvent(completed);
    expect(sent.type === "item.completed" && sent.itemType === "assistant_text" && sent.text).toBe(redactSecretsInText("Done.  Key sk-ant-api03-abcdefghijklmnopqrstuvwxyz"));
    expect(savedReplyText("plain words")).toBe("plain words");
    expect(completed.type === "item.completed" && completed.itemType === "assistant_text" && completed.text).toBe(text);
  });

  it("masks a finished reply for its own bot only", () => {
    const remove = addHeldSecretScrubber((text, botId) => botId === "owner" ? text.replaceAll("apple", HELD_SECRET_MASK) : text);
    try {
      const completed = { ...words(""), type: "item.completed", itemType: "assistant_text", text: "The word is apple." } as RuntimeEvent;
      const own = publicReplyEvent(redactRuntimeEvent(completed, "owner"));
      const other = publicReplyEvent(redactRuntimeEvent(completed, "other"));
      expect(own.type === "item.completed" && own.itemType === "assistant_text" && own.text).toBe(`The word is ${HELD_SECRET_MASK}.`);
      expect(other.type === "item.completed" && other.itemType === "assistant_text" && other.text).toBe("The word is apple.");
    } finally { remove(); }
  });

  it("names a room reply's speaker on its words, and nothing on a direct chat's or on thinking", () => {
    const said = words("Hi ");
    expect(publicReplyEvent(said, "b2")).toMatchObject({ botId: "b2", delta: "Hi " });
    expect(publicReplyEvent(said)).toBe(said);
    const thinking = { ...said, streamKind: "reasoning_text" } as RuntimeEvent;
    expect(publicReplyEvent(thinking, "b2")).toBe(thinking);
  });
});

describe("JSON-only replies", () => {
  const completed = (text: string) => ({ ...words(""), type: "item.completed", itemType: "assistant_text", text }) as RuntimeEvent;

  it("keeps the original number and string representations in one valid JSON block", () => {
    expect(wantsJsonOnly("Sort by ID. Return only JSON with keys id, name.")).toBe(true);
    expect(wantsJsonOnly("Please reply with JSON only.")).toBe(true);
    expect(wantsJsonOnly("Return only JSON. Do not skip code fences.")).toBe(false);
    expect(wantsJsonOnly("Return only JSON. No fenced JSON blocks.")).toBe(true);
    expect(wantsJsonOnly("Return only JSON. Avoid code fences.")).toBe(true);
    expect(wantsJsonOnly("Return only JSON. Do not use Markdown fences.")).toBe(true);
    expect(wantsJsonOnly("Return only JSON without code fences.")).toBe(true);
    expect(wantsJsonOnly("Return only JSON without a JSON code fence.")).toBe(true);
    expect(wantsJsonOnly("Return only JSON. Put it in a JSON code fence.")).toBe(false);
    expect(wantsJsonOnly("Return only JSON. Wrap it in a fenced JSON block.")).toBe(false);
    expect(wantsJsonOnly("Return only JSON with key fences.")).toBe(true);
    expect(wantsJsonOnly("Return only JSON with keys markdown, fenced and blocks.")).toBe(true);
    expect(wantsJsonOnly("Return only valid JSON without Markdown fences.")).toBe(true);
    const body = '{"id":9007199254740993,"name":"a```b"}';
    const event = completed("```JSON\r\n" + body + "\r\n```");
    expect(formatCompletedReply(event, true)).toEqual(completed(body));
    expect(formatCompletedReply(event, false)).toBe(event);
    expect(formatCompletedReply(completed("```\n[1]\n```"), true)).toEqual(completed("[1]"));
  });

  it("leaves examples, commentary, malformed blocks and deltas alone", () => {
    for (const prompt of ["Do not return only JSON.", "Return only JSON in a fenced code block.", "Return only JSON with code blocks.", "Return only JSON with code fences.", "Show a JSON example.", "Return only JSONL."]) {
      expect(wantsJsonOnly(prompt)).toBe(false);
    }
    const block = "```json\n{}\n```";
    for (const event of [words(block), completed("Here " + block), completed(block + "\n" + block), completed("```json\n{\n```"), completed("{}")]) {
      expect(formatCompletedReply(event, true)).toBe(event);
    }
  });
});
