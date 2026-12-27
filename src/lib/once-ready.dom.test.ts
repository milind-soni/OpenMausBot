// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { onceReady, useReady } from "./once-ready";

const useOnce = onceReady();
let root: Root, seen: Record<"once" | "screen", boolean>;
function Probe({ known }: { known: boolean }) { seen = { once: useOnce("team", known, 500), screen: useReady(known, 500) }; return null; }
const draw = (known: boolean) => act(async () => root.render(createElement(Probe, { known })));
const open = () => { root = createRoot(document.body.appendChild(document.createElement("div"))); };

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.useFakeTimers(); open(); });
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); vi.unstubAllGlobals(); });

it("is ready once everything is known or the wait is over, and stays so", async () => {
  await draw(false);
  expect(seen).toEqual({ once: false, screen: false });
  await act(async () => { vi.advanceTimersByTime(499); });
  expect(seen).toEqual({ once: false, screen: false });
  await draw(true);
  expect(seen).toEqual({ once: true, screen: true });
  await draw(false);
  expect(seen).toEqual({ once: true, screen: true });
});

it("waits again for a screen that is opened again, not for what the whole page waits for once", async () => {
  await draw(false);
  expect(seen).toEqual({ once: true, screen: false });
  await act(async () => { vi.advanceTimersByTime(500); });
  expect(seen).toEqual({ once: true, screen: true });
});
