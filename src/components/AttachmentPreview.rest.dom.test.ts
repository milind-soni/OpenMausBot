// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { usePreviewZoom } from "./preview-zoom";

it("pans a retried image with the pointer that started the drag", () => {
  function Preview({ attempt }: { attempt: number }) {
    const zoom = usePreviewZoom();
    return createElement("div", { ref: zoom.stage },
      createElement("button", { onClick: () => zoom.step(1) }),
      createElement("img", { key: attempt, ref: zoom.image, style: zoom.style }));
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(createElement(Preview, { attempt: 1 })));
    flushSync(() => host.querySelector("button")!.click());
    flushSync(() => root.render(createElement(Preview, { attempt: 2 })));
    const image = host.querySelector("img")!;
    image.setPointerCapture = () => {};
    const send = (type: string, pointerId: number, clientX: number) => {
      flushSync(() => { image.dispatchEvent(new PointerEvent(type, { pointerId, clientX, button: 0 })); });
    };
    expect(image.style.touchAction).toBe("none");
    const start = image.style.transform;
    send("pointerdown", 1, 10);
    send("pointerdown", 2, 20);
    send("pointermove", 2, 40);
    send("pointerup", 2, 40);
    expect(image.style.transform).toBe(start);
    send("pointermove", 1, 15);
    expect(image.style.transform).toContain("translate(5px, 0px)");
    send("lostpointercapture", 1, 15);
    send("pointermove", 1, 20);
    expect(image.style.transform).toContain("translate(5px, 0px)");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
