// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CUSTOMERS_LINK } from "./connect-link";
import { useConnectLink } from "./use-connect-link";

const person = vi.hoisted(() => ({ admin: true as boolean | null }));
vi.mock("./use-owner-or-admin", () => ({ useOwnerOrAdmin: () => person.admin }));

type Place = Parameters<typeof useConnectLink>[1];
const dispatch = vi.fn();
const Page = ({ place }: { place: Place }) => { useConnectLink(dispatch, place); return null; };
let root: Root;
const show = async (place: Place) => {
  flushSync(() => root.render(createElement(Page, { place })));
  await new Promise((drawn) => setTimeout(drawn, 0));
};

beforeEach(() => { person.admin = true; dispatch.mockClear(); root = createRoot(document.createElement("div")); });
afterEach(() => { flushSync(() => root.unmount()); window.history.replaceState(null, "", "/"); });

it.each([
  [CUSTOMERS_LINK, { customers: true as const }, "customers"],
  ["/?connect=bots", { team: { id: "team-1" } }, "botAccess"],
])("%s opens its page of Settings once this place has said that it has it", async (link, place, section) => {
  window.history.replaceState(null, "", link);
  await show(null);
  expect(window.location.search).toBe("");
  expect(dispatch).not.toHaveBeenCalled();
  await show(place);
  await show({ ...place });
  expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section }]]);
});

it("opens nothing where there are no customers, also when the first one comes later", async () => {
  window.history.replaceState(null, "", CUSTOMERS_LINK);
  await show({});
  await show({ customers: true });
  expect(dispatch).not.toHaveBeenCalled();
});

it("opens nothing for a person who is not an admin", async () => {
  person.admin = false;
  window.history.replaceState(null, "", CUSTOMERS_LINK);
  await show({ customers: true });
  expect(dispatch).not.toHaveBeenCalled();
});
