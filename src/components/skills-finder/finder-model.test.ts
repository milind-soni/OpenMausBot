import { describe, expect, it } from "vitest";

import type { WorkspaceSkillItem, WorkspaceSkillsSnapshot } from "../../../shared/workspace-skills";
import {
  breadcrumbsForLocation,
  foldersForLocation,
  nextScopeForTransfer,
  parentLocation,
  skillsForLocation,
} from "./finder-model";
import { classifyPastedText } from "./finder-drop";
import { buildFileTree } from "./finder-tree";

const SAMPLE_SKILLS: WorkspaceSkillItem[] = [
  {
    id: "ws:code-review",
    name: "code-review",
    description: "Review PRs",
    origin: "workspace",
    source: "Created here",
    sourceKind: "created",
    enabled: true,
    scope: { allBots: true, departments: [], bots: [] },
    botOff: [],
    editable: true,
    readOnly: false,
    warnings: [],
    files: ["SKILL.md"],
    importedAt: "2026-01-01T00:00:00Z",
  },
  {
    id: "ws:sales-pitch",
    name: "sales-pitch",
    description: "Draft outreach",
    origin: "workspace",
    source: "Created here",
    sourceKind: "created",
    enabled: true,
    scope: { allBots: false, departments: ["Sales"], bots: [] },
    botOff: [],
    editable: true,
    readOnly: false,
    warnings: [],
    files: ["SKILL.md", "templates/email.md"],
    importedAt: "2026-01-01T00:00:00Z",
  },
];

const SNAPSHOT: WorkspaceSkillsSnapshot = {
  skills: SAMPLE_SKILLS,
  computerLocations: [{ id: "hermes", source: "hermes", label: "Hermes", path: "/tmp/.hermes/skills", count: 0, exists: true }],
  linkedFolders: [],
  localAvailable: true,
};

const BOTS = [
  { id: "b-eng", name: "Maya", section: "Engineering" },
  { id: "b-sales", name: "Theo", section: "Sales" },
];

describe("Skills Finder model", () => {
  it("computes parent folders and breadcrumbs cleanly", () => {
    const skillLoc = { kind: "skill" as const, skillId: "ws:sales-pitch", parent: { kind: "department" as const, department: "Sales" } };
    expect(parentLocation(skillLoc)).toEqual({ kind: "department", department: "Sales" });
    expect(parentLocation({ kind: "department", department: "Sales" })).toEqual({ kind: "root" });
    expect(parentLocation({ kind: "root" })).toBeNull();

    const crumbs = breadcrumbsForLocation(skillLoc, SNAPSHOT, BOTS, { root: "Skills", allBots: "All bots" });
    expect(crumbs.map((c) => c.label)).toEqual(["Skills", "Sales", "sales-pitch"]);

    expect(parentLocation({ kind: "bot", botId: "b-eng" }, BOTS)).toEqual({ kind: "department", department: "Engineering" });
    const botCrumbs = breadcrumbsForLocation({ kind: "bot", botId: "b-eng" }, SNAPSHOT, BOTS, { root: "Skills", allBots: "All bots" });
    expect(botCrumbs.map((c) => c.label)).toEqual(["Skills", "Engineering", "Maya"]);

    const deptFolders = foldersForLocation({ kind: "department", department: "Engineering" }, SNAPSHOT, ["Engineering", "Sales"], BOTS, {
      allBots: "All bots", workspaceSubtitle: "Workspace", departmentSubtitle: "Department", botSubtitle: "Bot",
    });
    expect(deptFolders.map((f) => f.label)).toEqual(["Maya"]);
  });

  it("filters skills by workspace, department, and bot folder", () => {
    expect(skillsForLocation({ kind: "all-bots" }, SNAPSHOT, BOTS).map((s) => s.name)).toEqual(["code-review"]);
    expect(skillsForLocation({ kind: "department", department: "Sales" }, SNAPSHOT, BOTS).map((s) => s.name)).toEqual(["code-review", "sales-pitch"]);
    expect(skillsForLocation({ kind: "bot", botId: "b-eng" }, SNAPSHOT, BOTS).map((s) => s.name)).toEqual(["code-review"]);
    expect(skillsForLocation({ kind: "bot", botId: "b-sales" }, SNAPSHOT, BOTS).map((s) => s.name)).toEqual(["code-review", "sales-pitch"]);
  });

  it("includes library-assigned skills under matching bots, departments, and all-bots", () => {
    const withLibrary: WorkspaceSkillsSnapshot = {
      ...SNAPSHOT,
      skills: [
        ...SAMPLE_SKILLS,
        {
          id: "library:release-notes",
          name: "release-notes",
          description: "Draft release notes",
          origin: "library",
          source: "library import",
          sourceKind: "local",
          enabled: true,
          scope: { allBots: false, departments: [], bots: ["b-eng"] },
          botOff: [],
          editable: false,
          readOnly: true,
          warnings: [],
          files: ["SKILL.md"],
          importedAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "library:org-policy",
          name: "org-policy",
          description: "Org policy",
          origin: "library",
          source: "library import",
          sourceKind: "local",
          enabled: true,
          scope: { allBots: true, departments: [], bots: [] },
          botOff: [],
          editable: false,
          readOnly: true,
          warnings: [],
          files: ["SKILL.md"],
          importedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    expect(skillsForLocation({ kind: "all-bots" }, withLibrary, BOTS).map((s) => s.name)).toEqual(["code-review", "org-policy"]);
    expect(skillsForLocation({ kind: "bot", botId: "b-eng" }, withLibrary, BOTS).map((s) => s.name)).toEqual([
      "code-review",
      "release-notes",
      "org-policy",
    ]);
    expect(skillsForLocation({ kind: "bot", botId: "b-sales" }, withLibrary, BOTS).map((s) => s.name)).toEqual([
      "code-review",
      "sales-pitch",
      "org-policy",
    ]);
  });

  it("updates scopes cleanly on copy vs cut transfers", () => {
    const copied = nextScopeForTransfer(
      { allBots: false, departments: ["Sales"], bots: [] },
      { kind: "department", department: "Engineering" },
      "copy",
      { kind: "department", department: "Sales" },
    );
    expect(copied).toEqual({ allBots: false, departments: ["Engineering", "Sales"], bots: [] });

    const moved = nextScopeForTransfer(
      { allBots: false, departments: ["Sales"], bots: [] },
      { kind: "department", department: "Engineering" },
      "cut",
      { kind: "department", department: "Sales" },
    );
    expect(moved).toEqual({ allBots: false, departments: ["Engineering"], bots: [] });

    expect(nextScopeForTransfer(moved, { kind: "all-bots" }, "cut")).toEqual({ allBots: true, departments: [], bots: [] });

    const toCloud = nextScopeForTransfer(moved, { kind: "device", deviceId: "cloud" }, "cut", { kind: "department", department: "Engineering" });
    expect(toCloud).toEqual({ allBots: false, departments: [], bots: [], devices: ["cloud"] });
    const copiedToVps = nextScopeForTransfer(toCloud, { kind: "device", deviceId: "vps:prod" }, "copy", { kind: "device", deviceId: "cloud" });
    expect(copiedToVps).toEqual({ allBots: false, departments: [], bots: [], devices: ["cloud", "vps:prod"] });
    const movedToVps = nextScopeForTransfer(toCloud, { kind: "device", deviceId: "vps:prod" }, "cut", { kind: "device", deviceId: "cloud" });
    expect(movedToVps).toEqual({ allBots: false, departments: [], bots: [], devices: ["vps:prod"] });
    expect(nextScopeForTransfer(movedToVps, { kind: "department", department: "Sales" }, "cut", { kind: "device", deviceId: "vps:prod" }))
      .toEqual({ allBots: false, departments: ["Sales"], bots: [] });
    expect(nextScopeForTransfer(movedToVps, { kind: "bot", botId: "maya" }, "cut", { kind: "device", deviceId: "vps:prod" }))
      .toEqual({ allBots: false, departments: [], bots: ["maya"] });
  });

  it("classifies pasted CLI commands, URLs, and raw SKILL.md markdown", () => {
    expect(classifyPastedText("npx skills add vercel-labs/skills --skill pr-review")).toEqual({
      kind: "source",
      source: "npx skills add vercel-labs/skills --skill pr-review",
    });
    expect(classifyPastedText("https://skills.sh/acme/tools/deploy")).toEqual({
      kind: "source",
      source: "https://skills.sh/acme/tools/deploy",
    });
    expect(classifyPastedText("---\nname: demo\ndescription: Demo\n---\nHello")).toEqual({
      kind: "markdown",
      text: "---\nname: demo\ndescription: Demo\n---\nHello",
    });
    expect(classifyPastedText("just normal chat text")).toBeNull();
  });

  it("builds a nested file tree with SKILL.md pinned first and folders sorted cleanly", () => {
    const tree = buildFileTree(["scripts/lib/auth.mjs", "scripts/sync.mjs", "references/api.md", "SKILL.md"]);
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual(["file:SKILL.md", "dir:references", "dir:scripts"]);
    const scripts = tree[2]!;
    expect(scripts.kind).toBe("dir");
    if (scripts.kind === "dir") {
      expect(scripts.children.map((n) => `${n.kind}:${n.name}`)).toEqual(["dir:lib", "file:sync.mjs"]);
    }
  });
});
