import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlanCard, PlanStepState } from "@/lib/task-plan";
import { TaskPlanView } from "./TaskPlanCard";

const steps = (...states: PlanStepState[]) => states.map((state, index) => ({ text: `Step ${index + 1}`, state }));
const card = (extra: Partial<PlanCard>): PlanCard => ({ state: "running", steps: steps("completed", "running", "pending"), done: 1, total: 3, progress: "determinate", ...extra });
const render = (extra: Partial<PlanCard> = {}, onWatch?: () => void) => renderToStaticMarkup(createElement(TaskPlanView, { title: "Scout's plan", card: card(extra), onWatch }));

describe("the plan card", () => {
  it("is a labelled region with its count and a determinate bar", () => {
    const html = render();
    expect(html).toContain('<section data-task-plan="running" aria-label="Scout&#x27;s plan"');
    expect(html).toContain("1 of 3 steps");
    expect(html).toContain("tabular-nums");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain('aria-valuemax="3"');
  });

  it("says every step's state in words, not by its mark alone", () => {
    const html = render({ state: "failed", steps: steps("completed", "running", "pending", "failed", "stopped"), total: 5, progress: "none" });
    for (const state of ["completed", "running", "pending", "failed", "stopped"]) expect(html).toContain(`data-step="${state}"`);
    for (const words of ["Done", "In progress", "To do", "Failed", "Not finished"]) expect(html).toContain(`>${words}</span>`);
    expect(html).not.toContain('role="progressbar"');
  });

  it("shows an indeterminate bar, with no made-up count, while a live plan has no steps", () => {
    const html = render({ steps: [], done: 0, total: 0, progress: "indeterminate" });
    expect(html).toContain('role="progressbar"');
    expect(html).not.toContain("aria-valuenow");
    expect(html).not.toContain("of 0 steps");
    expect(html).not.toContain("<ol");
  });

  it("offers the live computer only when it is given one to open", () => {
    expect(render()).not.toContain("View live computer");
    expect(render({}, () => {})).toContain("View live computer");
  });

  it("holds a long plan to its first steps until asked for all", () => {
    const many = render({ steps: steps(...Array.from({ length: 12 }, () => "pending" as const)), done: 0, total: 12 });
    expect(many.match(/data-step=/g)).toHaveLength(8);
    expect(many).toContain("Show all 12 steps");
    expect(render({ steps: steps(...Array.from({ length: 8 }, () => "pending" as const)), total: 8 })).not.toContain("Show all");
  });
});
