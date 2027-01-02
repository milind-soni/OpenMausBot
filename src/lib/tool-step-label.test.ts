import { describe, expect, it } from "vitest";
import { setLocale } from "./i18n";
import { toolStepLabel } from "./tool-step-label";

describe("toolStepLabel", () => {
  it.each([
    [{ name: "Bash", summary: "pnpm test" }, "Run a command"],
    [{ name: "pwd", summary: "pwd" }, "Run a command"],
    [{ name: "Read" }, "Read a file"],
    [{ name: "edit_file" }, "Edit a file"],
    [{ name: "replace_file_content" }, "Edit a file"],
    [{ name: "multi_replace_file_content" }, "Edit a file"],
    [{ name: "write_file" }, "Write a file"],
    [{ name: "write_to_file" }, "Write a file"],
    [{ name: "WebSearch" }, "Search the web"],
    [{ name: "mcp__omb__computer_batch" }, "Use the screen"],
    [{ name: "mcp__omb__screenshot" }, "Look at the screen"],
    [{ name: "mcp__claude_ai_Gmail__list_bots" }, "Check the team"],
    [{ name: "mcp__agents__trigger" }, "Manage automations"],
    [{ name: "mcp__agents__trigger_info" }, "Check automations"],
    // A chip from an earlier conversation keeps the name its call had.
    [{ name: "mcp__agents__create_trigger" }, "Create trigger"],
    [{ name: "agent_browser_click" }, "Use the browser"],
    [{ name: "GITHUB_GET_A_COMMIT" }, "Get a commit"],
    [{ name: "mcp__composio__LINEAR_CREATE_LINEAR_COMMENT" }, "Create linear comment"],
    [{ name: "mcp__notes__query_database" }, "Query database"],
    [{ name: "NotebookRead" }, "Notebook read"],
    [{ name: "tool" }, "Use a tool"],
    [{ name: "mcp__agents__mcp_server", label: "Removed MCP server linear" }, "Removed MCP server linear"],
  ])("names %o as %s", (tool, label) => {
    expect(toolStepLabel(tool)).toBe(label);
  });

  it("names a command-titled chip as a command, not by its command line", () => {
    expect(toolStepLabel({ name: "ls -la /Users/sam/project", summary: "ls -la /Users/sam/project" })).toBe("Run a command");
    expect(toolStepLabel({ name: "echo ok", summary: "echo ok", displaySummary: "Run echo ok" })).toBe("Run a command");
    expect(toolStepLabel({ name: "Bash", summary: "pnpm test", displaySummary: "Run tests" })).toBe("Run a command");
    expect(toolStepLabel({ name: "PowerShell", summary: "Get-ChildItem" })).toBe("Run a command");
    expect(toolStepLabel({ name: "powershell", summary: "Get-ChildItem -Force" })).toBe("Run a command");
    expect(toolStepLabel({ name: "local_shell", summary: "pnpm typecheck" })).toBe("Run a command");
    expect(toolStepLabel({ name: "run_shell_command", summary: "git status" })).toBe("Run a command");
    expect(toolStepLabel({ name: "exec_command", summary: "ls -la" })).toBe("Run a command");
    expect(toolStepLabel({ name: "mcp__agents__vm_exec", summary: "uname -a" })).toBe("Run a command");
    expect(toolStepLabel({ name: "agents_vm_exec", summary: "pwd" })).toBe("Run a command");
    expect(toolStepLabel({ name: "mcp_agents_vm_exec", summary: "pwd" })).toBe("Run a command");
    expect(toolStepLabel({ name: "computer_computer_exec", summary: "pwd" })).toBe("Run a command");
    expect(toolStepLabel({ name: "userShell", summary: "pwd" })).toBe("Run a command");
    expect(toolStepLabel({ name: "echo vault-pass-99", summary: "echo ••••••" })).toBe("Run a command");
  });

  it("renders displaySummary for non-shell tools and never collapses non-shell tools to Run a command", () => {
    const long = "echo " + "x".repeat(240);
    expect(toolStepLabel({ name: long.slice(0, 80), summary: long.slice(0, 200) })).toBe("Run a command");
    expect(toolStepLabel({ name: long, summary: long.slice(0, 200) })).toBe("Run a command");
    expect(toolStepLabel({ name: "lookup_data", summary: "lookup", displaySummary: "Find alpha" })).toBe("Find alpha");
    expect(toolStepLabel({ name: "grep notes", summary: "KEY=«redacted 38 chars» grep notes" })).toBe("Run a command");
    expect(toolStepLabel({ name: "Read notes", summary: "please Read notes", displaySummary: "Inspect notes" })).toBe("Inspect notes");
    expect(toolStepLabel({ name: "mcp__probe_fixture__probe_lookup", displaySummary: "Fixture alpha lookup" })).toBe("Fixture alpha lookup");
    expect(toolStepLabel({ name: "Run mcp_probe_fixture_probe_lookup", displaySummary: "Fixture alpha lookup" })).toBe("Fixture alpha lookup");
    expect(toolStepLabel({ name: "mcp__speedread__read", displaySummary: "Inspect the interface", whose: { person: "Ada", app: "Repo" } })).toBe("Inspect the interface · using Ada's Repo");
    expect(toolStepLabel({ name: "mcp__speedread__read", summary: "Inspect the interface" })).toBe("Read a file");
    expect(toolStepLabel({ name: "Read", summary: "read notes.md" })).toBe("Read a file");
    expect(toolStepLabel({ name: "mcp__agents__mcp_server", label: "Removed MCP server linear", displaySummary: "Remove linear" })).toBe("Removed MCP server linear");
  });

  it("says whose own account a step used, after what it did", () => {
    const whose = { person: "Ada", app: "Notion" };
    expect(toolStepLabel({ name: "mcp__own_apps__NOTION_SEARCH_NOTION_PAGE", whose })).toBe(`${toolStepLabel({ name: "mcp__own_apps__NOTION_SEARCH_NOTION_PAGE" })} · using Ada's Notion`);
    expect(toolStepLabel({ name: "mcp__mail__read_inbox", whose: { person: "Ada", app: "mail" } })).toBe("Read inbox · using Ada's mail");
    expect(toolStepLabel({ name: "Bash", summary: "ls", whose })).toBe("Run a command · using Ada's Notion");
  });

  it("keeps a line the server already wrote in words", () => {
    expect(toolStepLabel({ name: "Messaged @Ada" })).toBe("Messaged @Ada");
    expect(toolStepLabel({ name: "Send failed — the sending bot no longer exists" })).toBe("Send failed — the sending bot no longer exists");
  });
});

describe("a server notice on a step", () => {
  const answered = { name: "Resposta entregue à tarefa em espera" };
  it("preserves the server's localized title and still words client-coded notices", () => {
    setLocale("pt-br");
    try {
      expect(toolStepLabel(answered)).toBe(answered.name);
      expect(toolStepLabel({ name: "Resuming after a restart", nameCode: "chat.notice.resumingAfterRestart" })).toBe("Retomando após uma reinicialização");
      expect(toolStepLabel({ name: "Answer passed", nameCode: "toolStep.runCommand" })).toBe("Answer passed");
    } finally {
      setLocale("en");
    }
  });
});
