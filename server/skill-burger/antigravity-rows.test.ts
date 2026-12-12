import { describe, expect, it } from "vitest";

import { commandSummary, toolDetailPreview } from "../tool-summary.ts";
import { draftWorkflow } from "../../shared/skill-burger/draft.ts";
import { burgerLayers, computerRows, type RunMessage } from "../../shared/skill-burger/layers.ts";

let sequence = 0;
const ask: RunMessage = { id: "ask", role: "user", kind: "text", text: "Prepare the report" };
const row = (title: string, rawInput: Record<string, unknown>): RunMessage => {
  const id = `m${++sequence}`;
  return { id, role: "bot", kind: "activity", tool: { name: title.slice(0, 80), itemId: id, ok: true, summary: commandSummary(rawInput), input: toolDetailPreview(rawInput) } };
};
const mcp = (server: string, tool: string, args: Record<string, unknown>) =>
  row(`MCP Tool ${tool}`, { ServerName: server, ToolName: tool, Arguments: args });
const shell = (command: string, cwd?: string) => row(command.split("\n", 1)[0]!, { CommandLine: command, ...(cwd ? { Cwd: cwd } : {}) });
const layers = (...rows: RunMessage[]) => burgerLayers([ask, ...rows]);

describe("an Antigravity run", () => {
  it("reads a tool call as its server's tool, not as a shell command", () => {
    const found = layers(
      mcp("computer", "exec", { command: "pnpm test" }),
      mcp("composio", "GMAIL_SEND_EMAIL", { to: "a@example.com" }),
      mcp("browser", "agent_browser_open", { url: "https://example.com/a" }),
      mcp("agents", "coordinate_bots", { bot_ids: ["Kiwi"], message: "Check it" }),
      mcp("linear", "create_issue", { title: "Bug" }),
    );
    expect(found.map(({ kind, tool, where, replay }) => ({ kind, tool, where, replay }))).toEqual([
      { kind: "shell", tool: "computer.exec", where: "vm", replay: "exact" },
      { kind: "app", tool: "GMAIL_SEND_EMAIL", where: "app", replay: "exact" },
      { kind: "browser", tool: "agent_browser_open", where: "browser", replay: "exact" },
      { kind: "delegate", tool: "coordinate_bots", where: "bot", replay: "exact" },
      { kind: "app", tool: "mcp__linear__create_issue", where: "app", replay: "ai" },
    ]);
    expect(found[0]!.args).toEqual({ command: "pnpm test" });
  });

  it("makes no step of the app's own tools", () => {
    expect(layers(mcp("agents", "shared_computer", { action: "list" }), mcp("agents", "list_bots", {}))).toEqual([]);
  });

  it("keeps the whole command and its folder", () => {
    const command = "node -e '\nrequire(\"fs\").writeFileSync(\"report.txt\", \"done\")\n'";
    const draft = draftWorkflow([ask, shell(command, "/reports"), shell("git push origin main")]);
    expect(draft!.workflow.steps.map((step) => step.kind === "shell" && { run: step.run, cwd: step.cwd })).toEqual([
      { run: command, cwd: "/reports" },
      { run: "git push origin main", cwd: undefined },
    ]);
  });

  it("never replays a command whose record was cut", () => {
    const script = `cd reports\nnode -e '\n${"console.log(1)\n".repeat(600)}'`;
    for (const cut of [shell(script), row("Bash", { command: script }), mcp("computer", "exec", { command: script })]) {
      const [layer] = layers(cut);
      expect(layer).toMatchObject({ kind: "shell", replay: "ai" });
    }
  });

  it("never replays a command whose record was cut before its folder", () => {
    const command = (length: number) => `touch output.txt # ${"x".repeat(length)}`;
    const lost = Array.from({ length: 60 }, (_, i) => layers(shell(command(5_920 + i), "/reports"))[0]!).filter((layer) => !layer.args?.cwd);
    expect(new Set(lost.map((layer) => layer.replay))).toEqual(new Set(["ai"]));
    expect(layers(shell(command(100), "/reports"))).toMatchObject([{ replay: "exact", args: { cwd: "/reports" } }]);
  });

  it("reads file rows as a write, an edit or a look", () => {
    const found = layers(
      row("File notes/a.md", { Path: "notes/a.md", Content: "hello" }),
      row("File notes/b.md", { Path: "notes/b.md", Replacement: "new", Target: "old" }),
      row("File notes/c.md", { Path: "notes/c.md", StartLine: 3 }),
      shell("git push origin main"),
    );
    expect(found.map(({ kind, words, replay }) => ({ kind, words, replay }))).toEqual([
      { kind: "file", words: "a.md", replay: "exact" },
      { kind: "ai", words: "b.md", replay: "ai" },
      { kind: "shell", words: "git push origin main", replay: "exact" },
    ]);
    expect(found[0]!.args).toEqual({ path: "notes/a.md", content: "hello" });
    expect(found.map((layer) => layer.afterRead)).toEqual([undefined, undefined, true]);
  });

  it("keeps the kind of a call whose input was cut", () => {
    const long = "x".repeat(7_000);
    const found = layers(
      mcp("linear", "create_issue", { body: long }),
      mcp("agents", "show_html", { html: long }),
      row("File long.md", { Path: "long.md", Content: long }),
      row("File old.md", { Path: "old.md", Target: long, Replacement: "new" }),
    );
    expect(found.map(({ kind, tool, words, replay }) => ({ kind, tool, words, replay }))).toEqual([
      { kind: "app", tool: "mcp__linear__create_issue", words: "create issue", replay: "ai" },
      { kind: "ai", tool: "Write", words: "long.md", replay: "ai" },
      { kind: "ai", tool: "Edit", words: "old.md", replay: "ai" },
    ]);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])("reads a record cut %i characters into an escape", (shift) => {
    const content = `${"a".repeat(shift)}${"\\\u0001\"".repeat(900)}`;
    expect(layers(row("File odd.md", { Path: "odd.md", Content: content }))).toMatchObject([{ tool: "Write", words: "odd.md", replay: "ai" }]);
  });

  it.each(Array.from({ length: 40 }, (_, shift) => shift))("keeps the tool of a call cut inside a list, %i characters on", (shift) => {
    const ranges = Array.from({ length: 30 }, (_, i) => ({ range: `Sheet${i}!A1:B2`, rows: [i, true, "y".repeat(200)] }));
    const [layer] = layers(mcp("composio", "GOOGLESHEETS_BATCH_GET", { id: "z".repeat(shift), ranges }));
    expect(layer).toMatchObject({ kind: "app", tool: "GOOGLESHEETS_BATCH_GET", replay: "ai", args: { id: "z".repeat(shift) } });
    expect(JSON.stringify(layer!.args)).toContain("[… preview shortened]");
  });

  it("never replays a call whose record left out a value", () => {
    const many = Array.from({ length: 41 }, (_, i) => `A${i}`);
    for (const args of [{ ranges: many }, Object.fromEntries(many.map((key) => [key, 1])), { password: "hunter2" }]) {
      expect(layers(mcp("composio", "GOOGLESHEETS_BATCH_GET", args))).toMatchObject([{ tool: "GOOGLESHEETS_BATCH_GET", replay: "ai" }]);
      expect(layers(row("mcp__composio__GOOGLESHEETS_BATCH_GET", args))).toMatchObject([{ tool: "GOOGLESHEETS_BATCH_GET", replay: "ai" }]);
    }
    expect(layers(mcp("composio", "GOOGLESHEETS_BATCH_GET", { ranges: many.slice(1) }))).toMatchObject([{ replay: "exact" }]);
  });

  it("finds its desktop actions", () => {
    expect(computerRows([ask, mcp("computer", "click", { x: 1, y: 2 })])).toEqual([
      { id: expect.any(String), tool: "click", ok: true, input: { x: 1, y: 2 } },
    ]);
  });
});
