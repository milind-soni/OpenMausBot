import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { PlanCard, PlanStepState } from "@/lib/task-plan";
import { TaskPlanView } from "./TaskPlanCard";

setLocale("en");
const card = (state: PlanCard["state"], marks: PlanStepState[], progress: PlanCard["progress"] = "determinate"): PlanCard => ({
  state, steps: marks.map((mark, index) => ({ text: `Step ${index + 1}`, state: mark })),
  done: marks.filter((mark) => mark === "completed").length, total: marks.length, progress,
});
const render = (plan: PlanCard, foot?: { words: string; onRetry?: () => void }) =>
  renderToStaticMarkup(createElement(TaskPlanView, { title: "Scout's plan", card: plan, foot }));

describe("the plan card", () => {
  it("names where a running plan stands, with its progress in words and a bar", () => {
    const html = render(card("running", ["completed", "running", "pending"]));
    expect(html).toContain('data-task-plan="running"');
    expect(html).toContain("Running");
    expect(html).toContain("1 of 3 steps completed");
    expect(html).toContain("33%");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="1"');
    expect(html.match(/<li /g)).toHaveLength(3);
    expect(html).not.toContain("aria-expanded");
  });

  it("says a step that did not finish in words, not only by its mark", () => {
    const html = render(card("stopped", ["completed", "stopped", "pending"]));
    expect(html).toContain("Stopped");
    expect(html).toContain("Not finished");
  });

  it("rests a finished plan as one line, its steps behind an expand button", () => {
    const html = render(card("completed", ["completed", "completed"]));
    expect(html).toContain("Done");
    expect(html).toContain("2 of 2 steps");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/<div id="[^"]+" hidden="">/);
  });

  it("shows a long plan's first steps and offers the rest", () => {
    const html = render(card("running", Array.from({ length: 12 }, () => "pending" as const)));
    expect(html.match(/<li /g)).toHaveLength(8);
    expect(html).toContain("Show all 12 steps");
  });

  it("keeps a stopped turn's words and Retry in its foot", () => {
    const html = render(card("stopped", ["completed", "stopped"]), { words: "You stopped this.", onRetry: () => {} });
    expect(html).toContain("You stopped this.");
    expect(html.match(/Retry/g)).toHaveLength(1);
    expect(render(card("stopped", ["stopped"]), { words: "Stopped" })).not.toContain("Retry");
  });
});
