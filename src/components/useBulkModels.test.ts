// @vitest-environment happy-dom
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { useBulkModels } from "./useBulkModels";

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

function Entries() {
  const sidebar = useBulkModels();
  const picker = useBulkModels("bot");
  return createElement(Fragment, null, sidebar.entry(), picker.entry());
}

afterEach(() => { delete (window as { ogb?: unknown }).ogb; });

it("shows both bulk actions locally and neither on a paired desktop", () => {
  expect(renderToStaticMarkup(createElement(Entries)).match(/<button/g)).toHaveLength(2);
  Object.assign(window, { ogb: { remoteClient: { active: true } } });
  expect(renderToStaticMarkup(createElement(Entries))).toBe("");
});
