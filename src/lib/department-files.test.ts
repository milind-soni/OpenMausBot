import { describe, expect, it, vi } from "vitest";
import {
  departmentFolderSegment,
  departmentRootPath,
  ensureFolderAncestors,
  folderAncestorPaths,
  scopedBreadcrumbs,
} from "./department-files";

describe("department-files", () => {
  it("sanitizes department names into safe single folder segments", () => {
    expect(departmentFolderSegment("Engineering")).toBe("Engineering");
    expect(departmentFolderSegment("R&D / Labs")).toBe("R&D - Labs");
    expect(departmentFolderSegment("..Ops..")).toBe("Ops");
  });

  it("maps Organization and department scopes to root paths", () => {
    expect(departmentRootPath("all")).toBe("");
    expect(departmentRootPath("")).toBe("");
    expect(departmentRootPath("Design")).toBe("departments/Design");
  });

  it("builds breadcrumbs relative to the active scope root", () => {
    expect(scopedBreadcrumbs("", "")).toEqual([]);
    expect(scopedBreadcrumbs("guides/q3", "")).toEqual([
      { label: "guides", path: "guides" },
      { label: "q3", path: "guides/q3" },
    ]);
    expect(scopedBreadcrumbs("departments/Design", "departments/Design")).toEqual([]);
    expect(scopedBreadcrumbs("departments/Design/Brand/2026", "departments/Design")).toEqual([
      { label: "Brand", path: "departments/Design/Brand" },
      { label: "2026", path: "departments/Design/Brand/2026" },
    ]);
  });

  it("creates missing ancestor folders idempotently and ignores 409 conflicts", async () => {
    expect(folderAncestorPaths("departments/Engineering/Specs")).toEqual([
      "departments",
      "departments/Engineering",
      "departments/Engineering/Specs",
    ]);
    const calls: string[] = [];
    const createFolder = vi.fn(async (path: string) => {
      calls.push(path);
      if (path === "departments") {
        throw Object.assign(new Error("exists"), { status: 409, body: { code: "exists" } });
      }
    });
    await ensureFolderAncestors("departments/Engineering", createFolder);
    expect(calls).toEqual(["departments", "departments/Engineering"]);
  });
});
