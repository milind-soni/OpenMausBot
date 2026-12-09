import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listBacklogTasks, parseBacklogTaskMarkdown, updateBacklogTaskStatus } from "../backlog.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBacklogRoutes } from "./backlog.ts";
import { callRoute } from "./call-route.ts";

const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const serviceLoopback: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };

const tempDirs: string[] = [];
function makeTasksDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-backlog-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("backlog task store & routes", () => {
  it("parses frontmatter with folded YAML references and description section", () => {
    const raw = `---
id: TASK-2
title: '[LIMBEN/OpenMausBot] 补齐轻量 CLI 探针'
status: Needs you
references:
  - https://github.com/OrchestratorInc/agent-orchestrator
  - >-
    C:\\Users\\frank\\Documents\\frank\\Projects\\OpenMausBot\\server\\git\\working-copy-state.ts
priority: high
ordinal: 2000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
补齐轻量级 CLI 探针以替代重型调度。
<!-- SECTION:DESCRIPTION:END -->
`;
    const parsed = parseBacklogTaskMarkdown(raw, "task-2.md");
    expect(parsed).toEqual({
      id: "TASK-2",
      title: "[LIMBEN/OpenMausBot] 补齐轻量 CLI 探针",
      status: "Needs you",
      priority: "high",
      labels: [],
      references: [
        "https://github.com/OrchestratorInc/agent-orchestrator",
        "C:\\Users\\frank\\Documents\\frank\\Projects\\OpenMausBot\\server\\git\\working-copy-state.ts",
      ],
      createdDate: null,
      ordinal: 2000,
      description: "补齐轻量级 CLI 探针以替代重型调度。",
      fileName: "task-2.md",
    });
  });

  it("lists tasks ordered with Needs you first, then updates status preserving markdown body", async () => {
    const dir = makeTasksDir();
    writeFileSync(
      join(dir, "task-1 - first.md"),
      [
        "---",
        "id: TASK-1",
        "title: First task",
        "status: To Do",
        "priority: high",
        "ordinal: 1000",
        "references:",
        "  - https://example.com/a",
        "---",
        "",
        "## Description",
        "<!-- SECTION:DESCRIPTION:BEGIN -->",
        "Keep me intact",
        "<!-- SECTION:DESCRIPTION:END -->",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "task-2 - second.md"),
      [
        "---",
        "id: TASK-2",
        "title: Second task",
        "status: Needs you",
        "priority: low",
        "ordinal: 2000",
        "---",
      ].join("\n"),
      "utf8",
    );

    const routes = createBacklogRoutes({ tasksDir: () => dir });

    const forbidden = await callRoute(routes, { method: "GET", path: "/api/backlog/tasks", auth: serviceLoopback });
    expect(forbidden.status).toBe(403);

    const initial = await callRoute(routes, { method: "GET", path: "/api/backlog/tasks", auth: owner });
    expect(initial.status).toBe(200);
    expect((initial.body as { tasks: Array<{ id: string }> }).tasks.map((task) => task.id)).toEqual(["TASK-2", "TASK-1"]);

    const filtered = await callRoute(routes, { method: "GET", path: "/api/backlog/tasks?status=To%20Do", auth: owner });
    expect(filtered.status).toBe(200);
    expect((filtered.body as { tasks: Array<{ id: string }> }).tasks.map((task) => task.id)).toEqual(["TASK-1"]);

    const badFilter = await callRoute(routes, { method: "GET", path: "/api/backlog/tasks?status=Unknown", auth: owner });
    expect(badFilter.status).toBe(400);

    const patched = await callRoute(routes, {
      method: "PATCH",
      path: "/api/backlog/tasks/TASK-1",
      body: { status: "In Progress" },
      auth: owner,
    });
    expect(patched.status).toBe(200);
    expect((patched.body as { task: { status: string } }).task.status).toBe("In Progress");

    const onDisk = readFileSync(join(dir, "task-1 - first.md"), "utf8");
    expect(onDisk).toContain("status: In Progress");
    expect(onDisk).toContain("Keep me intact");
    expect(onDisk).toContain("https://example.com/a");

    const updatedDone = updateBacklogTaskStatus("task-1", "Done", dir);
    expect(updatedDone?.status).toBe("Done");

    const badStatus = await callRoute(routes, {
      method: "PATCH",
      path: "/api/backlog/tasks/TASK-1",
      body: { status: "Bogus" },
      auth: owner,
    });
    expect(badStatus.status).toBe(400);

    const missing = await callRoute(routes, {
      method: "PATCH",
      path: "/api/backlog/tasks/TASK-999",
      body: { status: "Done" },
      auth: owner,
    });
    expect(missing.status).toBe(404);
  });

  it("returns empty exists=false when tasks directory does not exist", () => {
    const missingDir = join(tmpdir(), "omb-backlog-does-not-exist-987654");
    expect(listBacklogTasks(missingDir)).toEqual({
      tasks: [],
      tasksDir: missingDir,
      exists: false,
    });
  });
});
