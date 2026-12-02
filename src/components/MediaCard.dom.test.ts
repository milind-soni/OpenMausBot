// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { MediaCard as Card } from "../../shared/media-card";
import { setLocale } from "@/lib/i18n";
import { workingFileStrips } from "@/lib/media-card";
import { MediaRow } from "./MediaCard";
import { ChatBusyContext } from "./MessageActions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { document.body.innerHTML = ""; });

const PROMPT = "A quiet harbour at sunrise";
const making: Card = { tool: "generate_image", prompt: PROMPT, aspect: "16:9", status: "making" };
const done: Card = { ...making, status: "done", model: "gpt-image-2", width: 1536, height: 1024 };
const picture = (name: string) => ({ kind: "image" as const, path: `/store/${name}.png`, mime: "image/png" });
const row = (id: string, media: Card, attachments?: Array<ReturnType<typeof picture>>) => ({ id, kind: "text", at: 0, media, ...(attachments ? { attachments } : {}) });

async function draw(rows: ReturnType<typeof row>[], botWorking: boolean) {
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  const strips = workingFileStrips(rows);
  const drawn: ReactElement[] = rows.map((message) => createElement(MediaRow, { key: message.id, message, strips, threadId: "thread" }));
  await act(async () => { createRoot(host).render(createElement(ChatBusyContext, { value: botWorking }, drawn)); });
  return host;
}

it("says what is being made, with the prompt, while the bot works", async () => {
  const host = await draw([row("a", making)], true);
  const card = host.querySelector('[data-look="media-card"]')!;
  expect(card.getAttribute("data-media-phase")).toBe("making");
  expect(card.querySelector('[role="status"]')!.textContent).toContain("Making an image…");
  expect(card.textContent).toContain(PROMPT);
  expect(card.querySelector("a[download]")).toBeNull();
});

it("shows the made image in the same card with its model, size and a download", async () => {
  const host = await draw([row("a", done, [picture("harbour")])], false);
  const card = host.querySelector('[data-look="media-card"]')!;
  expect(card.getAttribute("data-media-phase")).toBe("done");
  expect(card.querySelector("img")!.getAttribute("src")).toBe("/api/attachments/harbour.png");
  expect(card.textContent).toContain("GPT Image 2 · 1536 × 1024");
  expect(card.querySelector("a[download]")!.getAttribute("download")).toBe("a-quiet-harbour-at-sunrise.png");
  expect(card.textContent).not.toContain("Making an image");
});

it("says why in one line when nothing was made, and when the bot stopped before it finished", async () => {
  const failed = await draw([row("a", { ...making, status: "failed", reason: "OpenAI turned the request down." })], true);
  expect(failed.querySelector('[data-media-phase="failed"]')!.textContent).toBe("OpenAI turned the request down.");
  expect(failed.querySelector("figure")).toBeNull();

  const stalled = await draw([row("b", making)], false);
  expect(stalled.querySelector('[data-media-phase="stalled"]')!.textContent).toBe("The image wasn't finished.");
});

it("draws a run of working files as one strip of small pictures, never as cards", async () => {
  const frame = (n: number): Card => ({ ...done, savedAs: `board/${n}.png`, attachments: [picture(`frame-${n}`)] });
  const host = await draw([row("a", frame(1)), row("b", frame(2)), row("c", { ...making, savedAs: "board/3.png" })], true);
  expect(host.querySelectorAll('[data-look="media-strip"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-look="media-card"]')).toHaveLength(0);
  expect(host.querySelectorAll('[data-look="media-strip"] li')).toHaveLength(3);
  expect(host.querySelectorAll('[data-look="media-strip"] img')).toHaveLength(2);
  expect(host.querySelector('[data-look="media-strip"] p')!.textContent).toBe("Making working files… 2 of 3");
});

it("puts a made image in the chat's message box with Edit, and offers no Edit outside a bot's chat", async () => {
  const drafts = await import("@/lib/drafts");
  const { ChatRowsContext } = await import("./ChatRows");
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  const message = row("a", done, [picture("harbour")]);
  const rows = { botId: "bot", threadId: "thread" } as unknown as NonNullable<Parameters<typeof ChatRowsContext.Provider>[0]["value"]>;
  await act(async () => { createRoot(host).render(createElement(ChatRowsContext, { value: rows }, createElement(MediaRow, { message, strips: new Map(), threadId: "thread" }))); });
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-media-edit]")!.click(); });
  expect(drafts.getDraftAttachments(localStorage, "bot:bot:thread")).toEqual([
    expect.objectContaining({ kind: "image", path: "/store/harbour.png", mime: "image/png", name: "a-quiet-harbour-at-sunrise.png" }),
  ]);
  expect((await draw([row("b", done, [picture("harbour")])], false)).querySelector("[data-media-edit]")).toBeNull();
});
