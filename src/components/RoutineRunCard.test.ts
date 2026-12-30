import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { RoutineRunCardData } from "../../shared/routine-run";
import type { Message } from "@/state/store";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";

function message(
  status: RoutineRunCardData["status"],
  patch: Partial<RoutineRunCardData> = {},
): Message {
  return {
    id: "routine-run-card",
    role: "bot",
    kind: "routine.run",
    at: 1,
    text: "Morning brief routine update",
    routineRun: {
      runId: "run-1",
      routineId: "routine-1",
      routineName: "Morning brief",
      status,
      executionThreadId: "execution-thread",
      ...patch,
    },
  };
}

describe("RoutineRunCard", () => {
  it("shows the run's tokens and cost when it has them, and nothing when it has none", () => {
    const priced = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed"), usage: { tokens: 12_400, costUsd: 0.18 } }));
    expect(priced).toContain("12.4k tokens · $0.18");
    const unpriced = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed"), usage: { tokens: 800, costUsd: null } }));
    expect(unpriced).toContain("800 tokens");
    expect(unpriced).not.toContain("$");
    expect(renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed") }))).not.toContain("data-routine-run-usage");
  });
  it("shows a small positive run cost as below a tenth of a cent, not as free", () => {
    const tiny = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed"), usage: { tokens: 40, costUsd: 0.0003 } }));
    expect(tiny).toContain("&lt;$0.001");
    expect(tiny).not.toContain("$0.000");
  });
  it("dates the receipt by its scheduled occurrence, with a legacy message-time fallback", () => {
    const at = Date.UTC(2026, 8, 9, 9);
    const dated = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed", { scheduledFor: at }) }));
    expect(dated).toContain(`dateTime="${new Date(at).toISOString()}"`);
    const legacy = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed") }));
    expect(legacy).toContain('dateTime="1970-01-01T00:00:00.001Z"');
  });
  it("says a run may use the person's lent computer only when it carries the opt-in", () => {
    const lent = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("running", { useLentComputer: true }) }));
    expect(lent).toContain("This run may use your lent computer");
    const plain = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("running") }));
    expect(plain).not.toContain("This run may use your lent computer");
  });
  it("shows a compact completion receipt and a path to the isolated run", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { summary: "The brief is ready with three follow-ups." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Morning brief");
    expect(markup).toContain("Completed");
    expect(markup).toContain("The brief is ready with three follow-ups.");
    expect(markup).toContain("Open run");
    expect(markup).toContain('aria-label="Morning brief routine run: Completed"');
  });

  it("keeps a long dated report available behind a collapsed disclosure", () => {
    const summary = `The brief is ready. ${"Detailed result. ".repeat(25)}\nFinal follow-up.`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { summary }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Show report");
    expect(markup).toContain(summary);
    expect(markup).toContain("<details ");
    expect(markup).not.toContain("<details open");
    expect(markup).toContain('aria-label="Open run for Morning brief"');
  });

  it("keeps a terminal team-goal outcome distinct from scheduler completion", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { goalStatus: "blocked", summary: "The team needs a missing credential." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Blocked");
    expect(markup).not.toContain(">Completed<");
    expect(markup).toContain("The team needs a missing credential.");
  });

  it("labels a queued run held behind a busy target as deferred", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("queued", { deferredAt: Date.UTC(2026, 8, 14, 12) }),
    }));

    expect(markup).toContain("Deferred: target busy");
    expect(markup).not.toContain("Queued");
    expect(markup).toContain('aria-label="Morning brief routine run: Deferred: target busy"');
  });

  it("keeps the plain queued label when no deferral was recorded", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("queued") }));

    expect(markup).toContain("Queued");
    expect(markup).not.toContain("Deferred: target busy");
  });

  it("does not describe delegated work as a question or approval", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("waiting", { summary: "Waiting for work it handed on to finish." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Waiting for work it handed on to finish.");
    expect(markup).toContain("Open run");
    expect(markup).not.toContain("Needs your input");
    expect(markup).not.toContain("Review");
  });

  it("keeps an explicit team-goal input request actionable", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("waiting", { goalStatus: "needs-input", summary: "Which region should I use?" }),
      onOpen: vi.fn(),
    }));
    expect(markup).toContain("Needs your input");
    expect(markup).toContain('aria-label="Review for Morning brief"');
  });

  it("shows a concise error without dumping a verbose run log into chat", () => {
    const verbose = `Provider failed ${"trace-line ".repeat(100)}`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("failed", { error: verbose }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Failed");
    expect(markup).toContain("Provider failed");
    expect(markup).toContain("…");
    expect(markup).not.toContain(verbose);
  });

  it("keeps a concise text fallback visible for an incomplete or newer payload", () => {
    const legacy: Message = {
      id: "legacy-run",
      role: "bot",
      kind: "routine.run",
      at: 1,
      text: "Morning brief completed.",
    };

    const markup = renderToStaticMarkup(createElement(RoutineRunCard, { message: legacy }));
    expect(markup).toContain("Morning brief completed.");
  });

  it("does not offer a dead navigation action when the execution task is unavailable", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("missed", { executionThreadId: undefined, error: "Computer was offline." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Missed");
    expect(markup).not.toContain("Open run");
  });

  it("recognizes only an execution thread still present in the owning bot's tasks", () => {
    const tasks = [{ threadId: "source-thread" }, { threadId: "execution-thread" }];

    expect(hasRoutineExecutionTask(tasks, "execution-thread")).toBe(true);
    expect(hasRoutineExecutionTask(tasks, "deleted-thread")).toBe(false);
    expect(hasRoutineExecutionTask(undefined, "execution-thread")).toBe(false);
  });
});

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("RoutineRunCard shortened detail", () => {
  it("keeps an emoji whole when a long summary is cut at 280 characters", () => {
    const summary = `${"w".repeat(277)} ${"\u{1F600}"} ${"tail words ".repeat(10)}`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { summary }),
    }));

    expect(loneSurrogate.test(markup)).toBe(false);
    expect(markup).toContain(`${"w".repeat(277)}…`);
  });

  it("keeps a joined emoji whole when the cut lands inside it", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const summary = `${"w".repeat(276)} ${family} ${"tail words ".repeat(10)}`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { summary }),
    }));

    const detail = /<p class="mt-1\.5[^"]*">([^<]*)<\/p>/.exec(markup)?.[1] ?? "";
    expect(detail).not.toBe("");
    expect(detail).not.toContain("\u{1F468}");
    expect(detail).toBe(`${"w".repeat(276)}…`);
  });

  it("keeps a decomposed accent with its letter when a long error is cut", () => {
    const error = `${"e".repeat(278)}e\u0301 ${"trace ".repeat(10)}`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("failed", { error }),
    }));

    expect(markup).not.toContain(`${"e".repeat(278)}e…`);
    expect(markup).toContain(`${"e".repeat(278)}…`);
  });

  it("keeps an emoji whole in the text fallback of an incomplete payload", () => {
    const legacy: Message = {
      id: "legacy-run",
      role: "bot",
      kind: "routine.run",
      at: 1,
      text: `${"w".repeat(277)} ${"\u{1F600}"} ${"tail words ".repeat(10)}`,
    };
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, { message: legacy }));

    expect(loneSurrogate.test(markup)).toBe(false);
  });

  it("shortens long plain-text details exactly as before", () => {
    const summary = `${"word ".repeat(80)}end`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { summary }),
    }));
    const clean = summary.replace(/\s+/g, " ").trim();

    expect(markup).toContain(`${clean.slice(0, 279).trimEnd()}…`);
  });
});
