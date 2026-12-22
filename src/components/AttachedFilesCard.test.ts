import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { groupActivityRuns, groupTranscript } from "@/lib/activity-runs";
import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { simpleRowLayout } from "./chat-bubble";

vi.mock("./AttachmentPreview", async (original) => {
  const actual = await original<typeof import("./AttachmentPreview")>();
  return {
    ...actual,
    AttachedFileChip: (props: Parameters<typeof actual.AttachedFileChip>[0]) =>
      createElement("span", { "data-chip-message": props.message?.messageId }, createElement(actual.AttachedFileChip, props)),
  };
});
const { AttachedFilesCard } = await import("./AttachmentGallery");

setLocale("en");
let at = 0;
const deliver = (name: string) => ({ kind: "file" as const, path: `/store/${name}`, mime: "text/markdown", name });
const filed = (id: string, name: string, extra: Partial<Message> = {}): Message =>
  ({ id, at: ++at, role: "bot", kind: "text", text: "", turnId: "turn-1", attachments: [deliver(name)], ...extra });
const said = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, at: ++at, role: "bot", kind: "text", text, turnId: "turn-1", ...extra });
const shown = (items: ReturnType<typeof groupTranscript>) => items.map((item) => item.kind === "message" ? item.message.id : `${item.kind}:${item.messages.map((one) => one.id).join(",")}`);

describe("files a bot attaches one by one", () => {
  it("stand as one files card when two or more come together in a turn", () => {
    const items = groupTranscript([said("intro", "Here they are."), filed("a", "notes.md"), filed("b", "summary.md"), filed("c", "decisions.md"), said("end", "Done.", { turnTerminal: true })]);
    expect(shown(items)).toEqual(["intro", "files:a,b,c", "end"]);
  });

  it("leave a single file, words, voice notes and other turns alone", () => {
    expect(shown(groupTranscript([filed("a", "notes.md"), said("x", "and")]))).toEqual(["a", "x"]);
    expect(shown(groupTranscript([filed("a", "notes.md"), filed("b", "plan.md", { text: "Here." })]))).toEqual(["a", "b"]);
    expect(shown(groupTranscript([filed("a", "notes.md"), filed("b", "memo.mp3", { attachments: [{ kind: "audio", path: "/store/memo.mp3", mime: "audio/mpeg" }] })]))).toEqual(["a", "b"]);
    expect(shown(groupTranscript([filed("a", "notes.md"), filed("b", "plan.md", { turnId: "turn-2" })]))).toEqual(["a", "b"]);
  });

  it("keep their card when someone reacts to it, and keep a reaction on a later file shown", () => {
    const reacted: Partial<Message> = { reactions: [{ emoji: "👍", by: "me" }] };
    expect(shown(groupTranscript([filed("a", "notes.md", reacted), filed("b", "plan.md"), filed("c", "memo.md")]))).toEqual(["files:a,b,c"]);
    expect(shown(groupTranscript([filed("a", "notes.md"), filed("b", "plan.md", reacted), filed("c", "memo.md")]))).toEqual(["a", "files:b,c"]);
  });

  it("are not grouped in a room", () => {
    expect(groupActivityRuns([filed("a", "notes.md"), filed("b", "plan.md")]).map((item) => item.kind)).toEqual(["message", "message"]);
  });

  it("stay shown while tool steps are hidden, beside the bot's own words", () => {
    const items = groupTranscript([said("intro", "Here they are."), filed("a", "notes.md"), filed("b", "plan.md")]);
    expect(items.map((item) => item.kind)).toEqual(["message", "files"]);
    expect(simpleRowLayout(items, { botId: "bot", showToolCalls: false, unreadIds: null }).joins[0]).toEqual({ above: false, below: true });
  });
});

describe("the files card", () => {
  const card = (messages: Array<{ id: string; attachments: Message["attachments"] }>) =>
    renderToStaticMarkup(createElement(AttachedFilesCard, { threadId: "t", messages }));

  it("counts the files above a chip for each", () => {
    const html = card([{ id: "m1", attachments: [deliver("notes.md")] }, { id: "m2", attachments: [deliver("summary.md")] }, { id: "m3", attachments: [deliver("decisions.md")] }]);
    expect(html.match(/data-files-card/g)).toHaveLength(1);
    expect(html).toContain("3 attachments");
    for (const name of ["notes.md", "summary.md", "decisions.md"]) expect(html).toContain(name);
    expect(html.match(/aria-label="Save a copy of /g)).toHaveLength(3);
  });

  it("asks for each file through the message that holds it", () => {
    const html = card([{ id: "m1", attachments: [deliver("notes.md")] }, { id: "m2", attachments: [deliver("summary.md")] }]);
    expect([...html.matchAll(/data-chip-message="([^"]+)"/g)].map((match) => match[1])).toEqual(["m1", "m2"]);
  });

  it("keeps a picture as a thumbnail inside the card, counted with the files", () => {
    const html = card([{ id: "m1", attachments: [deliver("notes.md")] }, { id: "m2", attachments: [{ kind: "image", path: "/store/123e4567-e89b-42d3-a456-426614174000.png", mime: "image/png" }] }]);
    expect(html).toMatch(/^<section[^>]*data-files-card/);
    expect(html).toContain("2 attachments");
    expect(html).toContain("h-24");
  });
});
