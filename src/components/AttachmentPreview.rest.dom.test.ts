// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { AttachmentThumbnail } from "./AttachmentPreview";

it("rests a picture in the chat a step below full brightness, and shows it as is on hover or focus", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(createElement(AttachmentThumbnail, { image: { src: "/chart.png", name: "Chart" }, onPreview: () => undefined })));
  const classes = host.querySelector("img")!.classList;
  expect(classes).toContain("brightness-[0.85]");
  expect(classes).toContain("group-hover/image:brightness-100");
  expect(classes).toContain("group-focus-within/image:brightness-100");
  flushSync(() => root.unmount());
  host.remove();
});
