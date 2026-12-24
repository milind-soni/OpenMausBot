import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { ScreenFrame, screenFramePreview } from "./ScreenFrame";

const shot = (patch: Partial<Message> = {}): Message =>
  ({ id: "shot 1", role: "bot", kind: "screen", hasImage: true, at: 1, ...patch }) as Message;

describe("screen frame preview", () => {
  it("loads the frame from the image route and picks a download extension from the mime type", () => {
    expect(screenFramePreview({ threadId: "t1", messageId: "shot 1" })).toMatchObject({
      src: "/api/threads/t1/messages/shot%201/image",
      name: "Bot's screen",
      downloadUrl: "/api/threads/t1/messages/shot%201/image",
      downloadName: "screen.png",
    });
    expect(screenFramePreview({ threadId: "t1", messageId: "shot" }, "image/jpeg").downloadName).toBe("screen.jpg");
  });

  it("shows a one-line thumbnail with a visible label and keeps the viewer closed", () => {
    const html = renderToStaticMarkup(createElement(ScreenFrame, { threadId: "t1", message: shot({ mime: "image/jpeg" }) }));

    expect(html).toContain("<button");
    expect(html).toContain("aria-label=\"Preview MausBot&#x27;s screen\"");
    expect(html).toContain("src=\"/api/threads/t1/messages/shot%201/image\"");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('width="48"');
    expect(html).toContain('height="32"');
    expect(html).toContain("object-contain");
    expect(html).toContain('<span class="truncate">MausBot&#x27;s screen</span>');
    expect(html).toContain("max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))]");
    expect(html).not.toContain("role=\"dialog\"");
  });

  it("renders nothing for a screen message with no image", () => {
    expect(renderToStaticMarkup(createElement(ScreenFrame, { threadId: "t1", message: shot({ hasImage: undefined }) }))).toBe("");
  });
});
