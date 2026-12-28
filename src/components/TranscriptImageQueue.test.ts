// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { workingFileStrips } from "@/lib/media-card";
import type { Message } from "@/state/store";

const mediaMock = vi.hoisted(() => ({
  wide: false,
}));

const parsed = vi.hoisted(() => [] as string[]);
vi.mock("mdast-util-from-markdown", async (original) => {
  const actual = await original<typeof import("mdast-util-from-markdown")>();
  return {
    ...actual,
    fromMarkdown: ((text: string, ...rest: unknown[]) => {
      parsed.push(text);
      return (actual.fromMarkdown as (...args: unknown[]) => unknown)(text, ...rest);
    }) as typeof actual.fromMarkdown,
  };
});

vi.mock("./media-pane/open-media", () => ({
  useMediaBesideChat: () => () => mediaMock.wide,
  useBesideFits: () => mediaMock.wide,
}));

vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  useStore: () => ({
    state: {
      computerOpen: false,
      settingsOpen: false,
      inspectorOpen: false,
      activityOpen: false,
      notificationsOpen: false,
      activeView: "chat",
      groups: [],
      bots: [],
      forkPanel: null,
    },
    dispatch: () => {},
  }),
}));

const { AttachmentGallery } = await import("./AttachmentGallery");
const { MarkdownImagePreview, messageImagePreviewUrl } = await import("./AttachmentPreview");
const { MediaRow } = await import("./MediaCard");
const { ScreenFrame } = await import("./ScreenFrame");
const {
  collectTranscriptImages,
  externalApprovalKey,
  TranscriptImageQueueProvider,
} = await import("./TranscriptImageQueue");
const { resolvePreviewQueue, useTranscriptImageQueue } = await import("./image-preview-queue-context");
const { MediaPaneContent } = await import("./media-pane/MediaPaneContent");
// Preload lazy dialog so happy-dom tests open synchronously on click.
await import("./AttachmentPreviewDialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  setLocale("en");
  mediaMock.wide = false;
  vi.stubGlobal("IntersectionObserver", class {
    private readonly callback: IntersectionObserverCallback;
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) {
      this.callback(
        [{ isIntersecting: true, target } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
    disconnect() {}
    unobserve() {}
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  });
});

afterEach(async () => {
  if (root) {
    const active = root;
    root = null;
    await act(async () => { active.unmount(); });
  }
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const textMsg = (patch: Partial<Message> & Pick<Message, "id" | "role">): Message =>
  ({ kind: "text", at: 1, ...patch }) as Message;

async function renderTree(node: React.ReactElement): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

async function openThumbnail(container: HTMLElement, title: string): Promise<void> {
  const trigger = container.querySelector<HTMLElement>(`[role="button"][title="${title}"]`)!;
  const img = trigger.querySelector("img")!;
  await act(async () => {
    img.dispatchEvent(new Event("load", { bubbles: false }));
  });
  await act(async () => {
    trigger.click();
  });
}

const PHOTO_A = "/store/123e4567-e89b-42d3-a456-426614174001.png";
const SAME_PHOTO = "/store/123e4567-e89b-42d3-a456-426614174002.png";
const ONLY_PHOTO = "/store/123e4567-e89b-42d3-a456-426614174003.png";
const uuidPath = (idx: number) =>
  `/store/123e4567-e89b-42d3-a456-${String(idx).padStart(12, "0")}.png`;

describe("collectTranscriptImages", () => {
  it("collects previewable images in reading order across all transcript sources and skips non-images and unapproved external URLs", () => {
    const extUrl = "https://cdn.example.com/a b.png";
    const normalizedExtUrl = "https://cdn.example.com/a%20b.png";
    const messages: Message[] = [
      textMsg({
        id: "u1",
        role: "user",
        text: [
          `<attached-image path="${PHOTO_A}" name="Photo.png" />`,
          '<attached-image path="/tmp/unscoped.png" name="Unscoped.png" />',
          "Plain user text ![sketch](/Users/me/sketch.png) must not become an image entry.",
        ].join("\n"),
      }),
      {
        id: "harness",
        role: "bot",
        kind: "text",
        text: "<system-reminder>Internal prompt</system-reminder>",
        at: 2,
      } as Message,
      textMsg({
        id: "b1",
        role: "bot",
        text: [
          "Here is a Windows screenshot:",
          "![win](C:\\Users\\me\\win-shot.png)",
          "[![linked](/Users/me/linked.png)](https://example.com/details)",
          "![ref chart][pic]",
          "$$",
          "![in-math](/Users/me/in-math.png)",
          "$$",
          "$$",
          "![after-orphan](/Users/me/after-orphan.png)",
          `![external](<${extUrl}>)`,
          "![inline](data:image/png;base64,AAA=)",
          "",
          "[pic]: /Users/me/ref.png",
        ].join("\n"),
        attachments: [
          { kind: "image", path: "/store/bot-attach.png", mime: "image/png" },
          { kind: "file", path: "/store/clip.mp4", mime: "video/mp4", name: "clip.mp4" },
          { kind: "file", path: "/store/audio.mp3", mime: "audio/mpeg", name: "audio.mp3" },
          { kind: "file", path: "/store/deck.pptx", mime: "application/pdf", name: "deck.pptx" },
        ],
      }),
      {
        id: "m-making",
        role: "bot",
        kind: "text",
        at: 3,
        media: { tool: "generate_image", prompt: "In progress", status: "making" },
      } as Message,
      {
        id: "m-done",
        role: "bot",
        kind: "text",
        at: 4,
        media: { tool: "generate_image", prompt: "Harbour sunrise", status: "done", model: "gpt-image-2" },
        attachments: [{ kind: "image", path: "/store/generated.png", mime: "image/png" }],
      } as Message,
      {
        id: "m-video",
        role: "bot",
        kind: "text",
        at: 5,
        media: { tool: "generate_video", prompt: "Clip", status: "done", model: "veo" },
        attachments: [{ kind: "file", path: "/store/clip-gen.mp4", mime: "video/mp4" }],
      } as Message,
      {
        id: "m-strip-1",
        role: "bot",
        kind: "text",
        at: 6,
        media: {
          tool: "generate_image",
          prompt: "Draft frame",
          status: "done",
          model: "gpt-image-2",
          savedAs: "board/panel-1.png",
          attachments: [{ kind: "image", path: "/store/strip-1.png", mime: "image/png" }],
        },
      } as Message,
      {
        id: "screen-1",
        role: "bot",
        kind: "screen",
        hasImage: true,
        mime: "image/jpeg",
        at: 7,
      } as Message,
      {
        id: "handoff-1",
        role: "bot",
        kind: "activity",
        handoff: { targetBotId: "b2", targetName: "Helper", task: "Check files" },
        attachments: [
          { kind: "image", path: "/store/handoff.png", mime: "image/png" },
          { kind: "file", path: "/store/notes.md", mime: "text/markdown", name: "notes.md" },
        ],
        at: 8,
      } as unknown as Message,
    ];

    const unapproved = collectTranscriptImages("thread/one", messages);
    expect(unapproved.map((entry) => entry.key)).toEqual([
      `attach:u1:${PHOTO_A}`,
      expect.stringMatching(/^md:b1:\d+$/),
      expect.stringMatching(/^md:b1:\d+$/),
      expect.stringMatching(/^md:b1:\d+$/),
      expect.stringMatching(/^md:b1:\d+$/),
      "attach:b1:/store/bot-attach.png",
      "media:m-done",
      "media:m-strip-1",
      "screen:screen-1",
      "attach:handoff-1:/store/handoff.png",
    ]);
    expect(unapproved[2]?.image.openUrl).toBe("https://example.com/details");
    expect(unapproved[3]?.sourceUrl).toBe("/Users/me/ref.png");
    expect(unapproved[4]?.sourceUrl).toBe("/Users/me/after-orphan.png");
    expect(unapproved[7]?.image.name).toBe("board/panel-1.png");
    expect(unapproved.some((entry) => entry.image.src === normalizedExtUrl)).toBe(false);
    expect(unapproved.some((entry) => entry.sourceUrl === "/Users/me/in-math.png")).toBe(false);
    expect(unapproved.some((entry) => entry.sourceUrl?.startsWith("data:"))).toBe(false);
    expect(unapproved.some((entry) => entry.messageId === "u1" && entry.kind === "md")).toBe(false);

    // Approving the percent-encoded rendered URL collects the raw destination containing spaces.
    const approved = collectTranscriptImages(
      "thread/one",
      messages,
      new Set([externalApprovalKey(normalizedExtUrl, "b1")]),
    );
    expect(approved.some((entry) => entry.image.src === normalizedExtUrl)).toBe(true);
    expect(approved).toHaveLength(unapproved.length + 1);
  });

  it("parses only the replies that hold a Markdown image", () => {
    const prose = (idx: number) => `## Update ${idx}\n\nCost is $${idx}, see [the report](https://example.com/${idx}).\n\n\`\`\`ts\nconst first = !list[${idx}];\n\`\`\``;
    const messages: Message[] = Array.from({ length: 200 }, (_, idx) =>
      textMsg({ id: `b${idx}`, role: "bot", text: prose(idx) }));
    messages[40] = textMsg({ id: "b40", role: "bot", text: `${prose(40)}\n\n![inline](/Users/me/inline.png)` });
    messages[90] = textMsg({ id: "b90", role: "bot", text: `${prose(90)}\n\n![reference][pic]\n\n[pic]: /Users/me/reference.png` });
    messages[150] = textMsg({ id: "b150", role: "bot", text: prose(150), attachments: [{ kind: "image", path: "/store/bot.png", mime: "image/png" }] });

    parsed.length = 0;
    const entries = collectTranscriptImages("t1", messages);

    expect(entries.map((entry) => [entry.messageId, entry.kind])).toEqual([["b40", "md"], ["b90", "md"], ["b150", "attach"]]);
    expect(new Set(parsed.map((text) => /^## Update (\d+)/.exec(text)?.[1]))).toEqual(new Set(["40", "90"]));
  });

  it("disambiguates identical image URLs across different messages and resolves split-block offset collisions", () => {
    const messages: Message[] = [
      textMsg({ id: "m1", role: "user", text: `<attached-image path="${SAME_PHOTO}" name="one.png" />` }),
      textMsg({
        id: "m2",
        role: "bot",
        text: "![first](/Users/me/first.png)\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![chart](/Users/me/chart.png)",
        attachments: [{ kind: "image", path: SAME_PHOTO, mime: "image/png" }],
      }),
    ];
    const entries = collectTranscriptImages("t1", messages);
    const queue = { entries, approveExternal: () => {}, isExternalApproved: () => false };

    const secondAttach = resolvePreviewQueue(queue, {
      messageId: "m2",
      kind: "attach",
      matchKey: SAME_PHOTO,
      image: entries[3]!.image,
    });
    expect(secondAttach.initialIndex).toBe(3);

    // Second block starts at local offset 0, colliding with first image's offset 0 and production src unless sourceUrl is validated.
    const blockShiftedMd = resolvePreviewQueue(queue, {
      messageId: "m2",
      kind: "md",
      matchKey: "0",
      sourceUrl: "/Users/me/chart.png",
      image: { src: messageImagePreviewUrl({ threadId: "t1", messageId: "m2" }, 0), name: "chart" },
    });
    expect(blockShiftedMd.initialIndex).toBe(2);
    expect(blockShiftedMd.images[blockShiftedMd.initialIndex]?.name).toBe("chart");

    // Local Markdown paths containing spaces are percent-encoded by react-markdown when passed as img.src.
    const spacedMessages: Message[] = [
      textMsg({ id: "s1", role: "bot", text: "![spaced](</Users/me/my chart.png>)\n\n![second](/Users/me/second.png)" }),
    ];
    const spacedEntries = collectTranscriptImages("t-space", spacedMessages);
    const spacedResolved = resolvePreviewQueue(
      { entries: spacedEntries, approveExternal: () => {}, isExternalApproved: () => false },
      {
        messageId: "s1",
        kind: "md",
        matchKey: "0",
        sourceUrl: "/Users/me/my%20chart.png",
        image: spacedEntries[0]!.image,
      },
    );
    expect(spacedResolved.initialIndex).toBe(0);
    expect(spacedResolved.images).toHaveLength(2);

    // Percent-encoded path separators in HTTP(S) URLs stay distinct across colliding block offsets.
    const urlA = "https://example.com/a%2Fb.png";
    const urlB = "https://example.com/a/b.png";
    const splitHttpMessages: Message[] = [
      textMsg({ id: "h1", role: "bot", text: `![first](${urlA})\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![second](${urlB})` }),
    ];
    const httpEntries = collectTranscriptImages("t-http", splitHttpMessages, new Set([
      externalApprovalKey(urlA, "h1"),
      externalApprovalKey(urlB, "h1"),
    ]));
    const secondHttp = resolvePreviewQueue(
      { entries: httpEntries, approveExternal: () => {}, isExternalApproved: () => true },
      { messageId: "h1", kind: "md", matchKey: "0", sourceUrl: urlB, image: { src: urlB, name: "second" } },
    );
    expect(secondHttp.initialIndex).toBe(1);
    expect(secondHttp.images[secondHttp.initialIndex]?.src).toBe(urlB);
  });
});

describe("TranscriptImageQueueProvider integration", () => {
  it("opens from AttachmentGallery, steps across MarkdownImagePreview, MediaCard, WorkingFileStrip and ScreenFrame, and wraps on arrows", async () => {
    const messages: Message[] = [
      textMsg({
        id: "m1",
        role: "user",
        text: `<attached-image path="${PHOTO_A}" name="user-a.png" />`,
      }),
      textMsg({
        id: "m2",
        role: "bot",
        text: "![inline](/Users/me/inline.png)",
      }),
      {
        id: "m3",
        role: "bot",
        kind: "text",
        at: 3,
        media: { tool: "generate_image", prompt: "Card art", status: "done", model: "gpt-image-2", width: 1024, height: 1024 },
        attachments: [{ kind: "image", path: "/store/card.png", mime: "image/png" }],
      } as Message,
      {
        id: "m4",
        role: "bot",
        kind: "text",
        at: 4,
        media: {
          tool: "generate_image",
          prompt: "Strip frame",
          status: "done",
          model: "gpt-image-2",
          savedAs: "board/strip-1.png",
          attachments: [{ kind: "image", path: "/store/strip-1.png", mime: "image/png" }],
        },
      } as Message,
      {
        id: "m5",
        role: "bot",
        kind: "screen",
        hasImage: true,
        at: 5,
      } as Message,
    ];
    const strips = workingFileStrips(messages);

    const container = await renderTree(
      createElement(
        TranscriptImageQueueProvider,
        { threadId: "t1", messages },
        createElement(AttachmentGallery, {
          images: [{ path: PHOTO_A, name: "user-a.png", private: true }],
          message: { threadId: "t1", messageId: "m1" },
        }),
        createElement(MarkdownImagePreview, {
          src: "/Users/me/inline.png",
          name: "inline.png",
          filePath: "/Users/me/inline.png",
          sourceOffset: 0,
          message: { threadId: "t1", messageId: "m2" },
        }),
        createElement(MediaRow, { message: messages[2] as never, strips, threadId: "t1" }),
        createElement(MediaRow, { message: messages[3] as never, strips, threadId: "t1" }),
        createElement(ScreenFrame, { threadId: "t1", message: messages[4]! }),
      ),
    );

    await openThumbnail(container, "Preview user-a.png");

    const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog()).not.toBeNull();
    expect(dialog().textContent).toContain("1 of 5");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(dialog().textContent).toContain("2 of 5");
    expect(dialog().textContent).toContain("inline");

    await act(async () => {
      dialog().querySelector<HTMLButtonElement>('button[aria-label="Next image"]')!.click();
    });
    expect(dialog().textContent).toContain("3 of 5");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(dialog().textContent).toContain("5 of 5");
    expect(dialog().textContent).toContain("Bot's screen");

    // Wrap forward to first image, then backward to last image.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(dialog().textContent).toContain("1 of 5");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(dialog().textContent).toContain("5 of 5");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    const thumbnail = container.querySelector<HTMLButtonElement>(`button[aria-label="Preview MausBot's screen"]`)!;
    expect(thumbnail.textContent).toContain("MausBot's screen");
    await act(async () => { thumbnail.click(); });
    expect(dialog().textContent).toContain("5 of 5");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("hides arrow navigation controls when only one image exists in the transcript", async () => {
    const messages: Message[] = [
      textMsg({ id: "m1", role: "user", text: `<attached-image path="${ONLY_PHOTO}" name="only.png" />` }),
    ];
    const container = await renderTree(
      createElement(
        TranscriptImageQueueProvider,
        { threadId: "t1", messages },
        createElement(AttachmentGallery, {
          images: [{ path: ONLY_PHOTO, name: "only.png", private: true }],
          message: { threadId: "t1", messageId: "m1" },
        }),
      ),
    );
    await openThumbnail(container, "Preview only.png");
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('button[aria-label="Previous image"]')).toBeNull();
    expect(dialog.querySelector('button[aria-label="Next image"]')).toBeNull();
    expect(dialog.textContent).toContain("Image preview");
    expect(dialog.textContent).not.toContain("1 of 1");
  });

  it("excludes external markdown images until approved and resets approvals on thread switch", async () => {
    const extUrl = "https://cdn.example.com/ext.png";
    function Harness() {
      const queue = useTranscriptImageQueue();
      return createElement(
        "div",
        null,
        createElement("span", { "data-queue-count": String(queue?.entries.length ?? 0) }),
        createElement(MarkdownImagePreview, {
          src: extUrl,
          name: "ext.png",
          queueMessageId: "b1",
        }),
      );
    }
    const messages = (id: string): Message[] => [
      textMsg({ id, role: "bot", text: `![ext](${extUrl})` }),
    ];

    function Wrapper() {
      const [threadId, setThreadId] = useState("t1");
      return createElement(
        TranscriptImageQueueProvider,
        { threadId, messages: messages("b1") },
        createElement("button", { type: "button", "data-switch": "1", onClick: () => setThreadId("t2") }, "Switch"),
        createElement(Harness),
      );
    }

    const container = await renderTree(createElement(Wrapper));
    expect(container.querySelector('[data-queue-count]')!.getAttribute("data-queue-count")).toBe("0");

    const loadButton = [...container.querySelectorAll("button")].find((b) => b.textContent === "Load image")!;
    await act(async () => { loadButton.click(); });
    expect(container.querySelector('[data-queue-count]')!.getAttribute("data-queue-count")).toBe("1");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-switch="1"]')!.click();
    });
    expect(container.querySelector('[data-queue-count]')!.getAttribute("data-queue-count")).toBe("0");
  });

  it("renders only the active dialog image on large transcripts and opens MediaPaneContent at initialIndex", async () => {
    const messages: Message[] = Array.from({ length: 50 }, (_, idx) =>
      textMsg({
        id: `m-${idx}`,
        role: "user",
        text: `<attached-image path="${uuidPath(idx)}" name="img-${idx}.png" />`,
      }),
    );
    const container = await renderTree(
      createElement(
        TranscriptImageQueueProvider,
        { threadId: "t-large", messages },
        createElement(AttachmentGallery, {
          images: [{ path: uuidPath(24), name: "img-24.png", private: true }],
          message: { threadId: "t-large", messageId: "m-24" },
        }),
      ),
    );

    await openThumbnail(container, "Preview img-24.png");
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("25 of 50");
    expect(dialog.querySelectorAll("img")).toHaveLength(1);

    await act(async () => { root?.unmount(); root = null; });

    const duplicateImages = [
      { src: "/api/attachments/dup.png", name: "first.png" },
      { src: "/api/attachments/dup.png", name: "second.png" },
    ];
    await renderTree(
      createElement(MediaPaneContent, {
        item: {
          kind: "image",
          image: duplicateImages[1]!,
          images: duplicateImages,
          initialIndex: 1,
        },
        full: true,
        onFullChange: () => {},
        docked: false,
        canDock: false,
        headerSlot: null,
        sideContainer: null,
        onClose: () => {},
      }),
    );
    const paneDialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(paneDialog().textContent).toContain("2 of 2");
    expect(paneDialog().textContent).toContain("second.png");

    // Stepping inside MediaPaneContent works, and a fresh open request resets back to requested initialIndex.
    await act(async () => {
      root!.render(
        createElement(MediaPaneContent, {
          item: {
            kind: "image",
            image: duplicateImages[0]!,
            images: duplicateImages,
            initialIndex: 0,
          },
          full: true,
          onFullChange: () => {},
          docked: false,
          canDock: false,
          headerSlot: null,
          sideContainer: null,
          onClose: () => {},
        }),
      );
    });
    expect(paneDialog().textContent).toContain("1 of 2");
    expect(paneDialog().textContent).toContain("first.png");
  });

  it("keeps the currently viewed image stable if earlier messages add images while the dialog is open", async () => {
    const screenMsg: Message = { id: "s1", role: "bot", kind: "screen", hasImage: true, at: 2 } as Message;
    const earlierMaking: Message = {
      id: "m0",
      role: "bot",
      kind: "text",
      at: 1,
      media: { tool: "generate_image", prompt: "Early", status: "making" },
    } as Message;
    const earlierDone: Message = {
      ...earlierMaking,
      media: { tool: "generate_image", prompt: "Early", status: "done", model: "gpt-image-2" },
      attachments: [{ kind: "image", path: "/store/early.png", mime: "image/png" }],
    } as Message;

    function LiveWrapper() {
      const [msgs, setMsgs] = useState<Message[]>([earlierMaking, screenMsg]);
      return createElement(
        TranscriptImageQueueProvider,
        { threadId: "t-live", messages: msgs },
        createElement("button", { type: "button", "data-complete": "1", onClick: () => setMsgs([earlierDone, screenMsg]) }, "Complete"),
        createElement(ScreenFrame, { threadId: "t-live", message: screenMsg }),
      );
    }

    const container = await renderTree(createElement(LiveWrapper));
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`button[aria-label="Preview MausBot's screen"]`)!.click();
    });
    const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog().textContent).toContain("Bot's screen");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-complete="1"]')!.click();
    });
    expect(dialog().textContent).toContain("Bot's screen");
  });
});
