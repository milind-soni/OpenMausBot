import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ advanced: false }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => mode.advanced }));

const { ToolActivity } = await import("./ToolActivity");
const { ActivityRun } = await import("./ActivityRun");

const render = (tool: Parameters<typeof ToolActivity>[0]["tool"]) => renderToStaticMarkup(createElement(ToolActivity, { tool }));

afterEach(() => {
  mode.advanced = false;
});

describe("ToolActivity in Simple mode", () => {
  it("names the step in plain words and keeps the tool's own name in the details", () => {
    const html = render({ name: "mcp__omb__computer_batch", ok: true, input: '{"actions":[]}' });
    expect(html).toContain("Use the screen · Completed · Tool details");
    expect(html).toMatch(/<span class="min-w-0 max-w-\[30rem\] truncate leading-5 font-medium">Use the screen<\/span>/);
    expect(html).toContain('data-testid="tool-name"');
    expect(html).toContain("mcp__omb__computer_batch");
  });

  it("shows the line the harness wrote for an MCP server change, in both modes, with the tool's name in the details", () => {
    const tool = { name: "mcp__agents__mcp_server", label: "Added MCP server linear · Turned on · Test: needs sign-in", ok: true };
    for (const advanced of [false, true]) {
      mode.advanced = advanced;
      const html = render(tool);
      expect(html, `advanced ${advanced}`).toContain("Added MCP server linear · Turned on · Test: needs sign-in · Completed · Tool details");
      expect(html, `advanced ${advanced}`).toMatch(/data-testid="tool-name">mcp__agents__mcp_server</);
    }
  });

  it("says which MCP server failed and why on the row itself, whole, in both modes, with the tool's name in the details", () => {
    const problem = "mail needs you to sign in before its tools work. Open Apps → MCP servers and sign in to it.";
    for (const advanced of [false, true]) {
      mode.advanced = advanced;
      const html = render({ name: "mcp__mail__search_threads", ok: false, problem, output: "Error dialing http://127.0.0.1:18080/b/REDACTED/mcp-mail" });
      expect(html, `advanced ${advanced}`).toContain(`<span class="min-w-0 max-w-[30rem] leading-5 font-medium">${problem}</span>`);
      expect(html, `advanced ${advanced}`).toMatch(/data-testid="tool-name">mcp__mail__search_threads</);
    }
  });

  it("keeps the problem line off a step that did not fail", () => {
    expect(render({ name: "mcp__mail__search_threads", ok: true, problem: "mail needs you to sign in." })).not.toContain("mail needs you to sign in.");
  });

  it("keeps a command off the row, where it reads as a plain step", () => {
    const html = render({ name: "Bash", ok: false, summary: "pnpm test --filter api", input: "pnpm test --filter api" });
    expect(html).toContain("Run a command · Failed · Tool details");
    expect(html).not.toContain('title="pnpm test --filter api"');
  });

  it("names a Composio slug by its action", () => {
    expect(render({ name: "GITHUB_GET_A_COMMIT", ok: true })).toContain("Get a commit · Completed");
  });

  it("renders displaySummary on non-shell tools without calling them Run a command, keeping the wire name in details", () => {
    const html = render({ name: "mcp__probe_fixture__probe_lookup", displaySummary: "Fixture alpha lookup", ok: true, input: '{"key":"alpha"}' });
    expect(html).toContain("Fixture alpha lookup · Completed · Tool details");
    expect(html).not.toContain("Run a command");
    expect(html).toMatch(/data-testid="tool-name">mcp__probe_fixture__probe_lookup</);
  });
});

it.each(["lookup_data", "query_data", "Read"])("shows the display summary for mixed-field %s rows in both modes", (name) => {
  const tool = { name, summary: name === "Read" ? "read notes.md" : "lookup", displaySummary: "Find alpha", ok: true };
  expect(render(tool)).toContain("Find alpha · Completed · Tool details");
  mode.advanced = true;
  expect(render(tool)).toContain(`${name} — Find alpha · Completed · Tool details`);
});

describe("ToolActivity in Advanced mode", () => {
  it("shows the tool name and command on the row, as before", () => {
    mode.advanced = true;
    const html = render({ name: "Bash", ok: true, summary: "pnpm test", input: "pnpm test" });
    expect(html).toContain("Bash · Completed · Tool details");
    expect(html).toMatch(/truncate leading-5 font-mono">Bash<\/span>/);
    expect(html).toContain('title="pnpm test"');
    expect(html).not.toContain('data-testid="tool-name"');
  });

  it("shows the tool name alongside displaySummary for non-shell tools", () => {
    mode.advanced = true;
    const html = render({ name: "mcp__probe_fixture__probe_lookup", displaySummary: "Fixture alpha lookup", ok: true, input: '{"key":"alpha"}' });
    expect(html).toContain("mcp__probe_fixture__probe_lookup — Fixture alpha lookup · Completed · Tool details");
    expect(html).toContain('title="Fixture alpha lookup"');
    expect(html).not.toContain("Run a command");

    const both = render({ name: "custom_lookup", summary: "lookup alpha", displaySummary: "Find alpha", ok: true });
    expect(both).toContain("custom_lookup — Find alpha · Completed · Tool details");
    expect(both).toContain('title="Find alpha"');
    expect(both).not.toContain('title="lookup alpha"');

    const fallback = render({ name: "custom_lookup", summary: "lookup alpha", ok: true });
    expect(fallback).toContain("custom_lookup · Completed · Tool details");
    expect(fallback).toContain('title="lookup alpha"');

    const shell = render({ name: "Bash", summary: "pnpm test", displaySummary: "Run tests", ok: true });
    expect(shell).toContain("Bash · Completed · Tool details");
    expect(shell).toContain('title="pnpm test"');
    expect(shell).not.toContain('title="Run tests"');
  });
});

describe("ActivityRun", () => {
  const steps = [
    { id: "a", at: 1, role: "bot" as const, kind: "activity" as const, tool: { name: "Bash", ok: true, summary: "ls" } },
    { id: "b", at: 2, role: "bot" as const, kind: "activity" as const, tool: { name: "ls -la /tmp", ok: true, summary: "ls -la /tmp" } },
    { id: "c", at: 3, role: "bot" as const, kind: "activity" as const, tool: { name: "mcp__omb__screenshot", ok: true } },
  ];

  it("sums a folded run up in plain words in Simple mode", () => {
    const html = renderToStaticMarkup(createElement(ActivityRun, { messages: steps, children: null }));
    expect(html).toContain("3 steps · Run a command ×2, Look at the screen");
  });

  it("keeps the tool names in Advanced mode", () => {
    mode.advanced = true;
    const html = renderToStaticMarkup(createElement(ActivityRun, { messages: steps, children: null }));
    expect(html).toContain("3 steps · Bash, ls -la /tmp, mcp__omb__screenshot");
  });
});

describe("ActivityRun at narrow widths", () => {
  it("lets the run's row shrink and truncate its summary instead of running off the screen", () => {
    const steps = [
      { id: "a", at: 1, role: "bot" as const, kind: "activity" as const, tool: { name: "Read", ok: true } },
      { id: "b", at: 2, role: "bot" as const, kind: "activity" as const, tool: { name: "mcp__omb__screenshot", ok: true } },
    ];
    const html = renderToStaticMarkup(createElement(ActivityRun, { messages: steps, children: null }));
    expect(html).toMatch(/<button[^>]*class="flex min-w-0 max-w-full /);
    expect(html).toContain('class="min-w-0 max-w-[480px] truncate font-medium leading-5"');
  });
});
