// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useTeamLook } from "./team-shell";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("marks the page only while it wears the team's layout", async () => {
  const Page = ({ on }: { on: boolean }) => { useTeamLook(on); return null; };
  const root = createRoot(document.createElement("div")), marked = () => "teamLayout" in document.documentElement.dataset;
  await act(async () => root.render(createElement(Page, { on: false })));
  expect(marked()).toBe(false);
  await act(async () => root.render(createElement(Page, { on: true })));
  expect(marked()).toBe(true);
  await act(async () => root.render(createElement(Page, { on: false })));
  expect(marked()).toBe(false);
  await act(async () => root.render(createElement(Page, { on: true })));
  await act(async () => root.unmount());
  expect(marked()).toBe(false);
});
