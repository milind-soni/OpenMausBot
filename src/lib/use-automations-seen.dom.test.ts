// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { useAutomationsSeenOnLeave } from "./use-automations-seen";

it("marks automation problems seen when the person leaves the Automations page, and not before", () => {
  const dispatch = vi.fn();
  function Probe({ view }: { view: string }) {
    useAutomationsSeenOnLeave(view, dispatch);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const show = (view: string) => flushSync(() => root.render(createElement(Probe, { view })));
  show("chat");
  show("routines");
  expect(dispatch).not.toHaveBeenCalled();
  show("chat");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "markAllRoutineRunsSeen" });
  show("files");
  expect(dispatch).toHaveBeenCalledTimes(1);
  flushSync(() => root.unmount());
});
