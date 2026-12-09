/** Helpers for department-scoped folders under `/api/team-files`. */

export const DEPARTMENT_FILES_ROOT = "departments";

/** Sanitize a department name into a single safe folder segment for `/api/team-files`. */
export function departmentFolderSegment(department: string): string {
  return department
    .trim()
    .replace(/[/\\]+/g, "-")
    .replace(/\.\.+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .trim();
}

/** Team-files root path for a scope: `""` for the whole Organization, or `departments/<Department>`. */
export function departmentRootPath(scope: string): string {
  if (!scope || scope === "all") return "";
  const segment = departmentFolderSegment(scope);
  return segment ? `${DEPARTMENT_FILES_ROOT}/${segment}` : "";
}

/** Breadcrumb segments relative to the active scope root. */
export function scopedBreadcrumbs(folder: string, scopeRoot: string): Array<{ label: string; path: string }> {
  if (!scopeRoot) {
    if (!folder) return [];
    const parts = folder.split("/").filter(Boolean);
    return parts.map((label, index) => ({ label, path: parts.slice(0, index + 1).join("/") }));
  }
  if (!folder || folder === scopeRoot) return [];
  const prefix = `${scopeRoot}/`;
  const relative = folder.startsWith(prefix) ? folder.slice(prefix.length) : folder;
  const parts = relative.split("/").filter(Boolean);
  return parts.map((label, index) => ({
    label,
    path: `${scopeRoot}/${parts.slice(0, index + 1).join("/")}`,
  }));
}

/** Ordered ancestor folder paths (`["departments", "departments/Engineering", ...]`) needed before writing into `folder`. */
export function folderAncestorPaths(folder: string): string[] {
  const parts = folder.split("/").filter(Boolean);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** Ensure every ancestor folder exists on the server, ignoring "already exists" (409) conflicts. */
export async function ensureFolderAncestors(
  folder: string,
  createFolder: (path: string) => Promise<unknown>,
): Promise<void> {
  for (const ancestor of folderAncestorPaths(folder)) {
    try {
      await createFolder(ancestor);
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === "number"
        ? (error as { status: number }).status
        : undefined;
      const code = (error as { body?: { code?: unknown } })?.body?.code;
      if (status === 409 || code === "exists") continue;
      throw error;
    }
  }
}
