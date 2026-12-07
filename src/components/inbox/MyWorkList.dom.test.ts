// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { MyWorkItem } from "@/lib/team-work-queue";
import { MyWorkList } from "./MyWorkList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (key: string, reason: MyWorkItem["reason"], department: string): MyWorkItem => ({
  key, reason, title: `Fabrikam renewal: 3-year pricing for the whole account ${key}`, ownerLabel: "Sales floor", department,
  entry: { kind: "group", groupId: "g1", groupName: "Sales floor", groupThreadId: key, task: { threadId: key, title: key, createdAt: 1, queued: false } },
  updatedAt: 0, preview: "Send the renewal quote",
});
let root: Root;
const onDepartmentChange = vi.fn();

beforeEach(async () => {
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(MyWorkList, {
      items: [item("t1", "approval", "Sales"), item("t2", "mention", "Support")], faces: [], now: 0,
      departments: ["Sales", "Support"], departmentFilter: "all", onDepartmentChange, onOpen: () => {},
    }));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

it("keeps each row to its lines, the reason and where it is on one line that truncates, with no chips", () => {
  const row = document.querySelector<HTMLElement>('[data-my-work-item="t1"]')!;
  const meta = row.querySelector<HTMLElement>("[data-my-work-item-dept]")!;
  expect(meta.textContent).toBe("Sales floor · Sales");
  expect(meta.className).toContain("truncate");
  expect(meta.parentElement!.className).not.toContain("flex-wrap");
  expect(row.querySelector("[data-my-work-item-reason]")?.textContent).toBe("Needs your answer");
  expect(row.querySelector(".rounded-full.px-2")).toBeNull();
});

it("filters by department with the Inbox's own dropdown, not a row of pills", async () => {
  expect(document.querySelector("[data-my-work-dept]")).toBeNull();
  const filter = document.querySelector<HTMLElement>("[data-my-work-dept-filter]");
  expect(filter).not.toBeNull();
});
