export type SkillFileTreeNode =
  | { kind: "dir"; name: string; path: string; children: SkillFileTreeNode[] }
  | { kind: "file"; name: string; path: string };

interface MutableDir {
  name: string;
  path: string;
  dirs: Map<string, MutableDir>;
  files: Array<{ name: string; path: string }>;
}

function toSortedNodes(dir: MutableDir): SkillFileTreeNode[] {
  const folderNodes: SkillFileTreeNode[] = [...dir.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((child) => ({
      kind: "dir",
      name: child.name,
      path: child.path,
      children: toSortedNodes(child),
    }));

  const fileNodes: SkillFileTreeNode[] = [...dir.files]
    .sort((a, b) => {
      if (a.path === "SKILL.md") return -1;
      if (b.path === "SKILL.md") return 1;
      return a.name.localeCompare(b.name);
    })
    .map((file) => ({ kind: "file", name: file.name, path: file.path }));

  const mainIndex = fileNodes.findIndex((n) => n.kind === "file" && n.path === "SKILL.md");
  if (mainIndex >= 0) {
    const [main] = fileNodes.splice(mainIndex, 1);
    return [main!, ...folderNodes, ...fileNodes];
  }
  return [...folderNodes, ...fileNodes];
}

export function buildFileTree(paths: readonly string[]): SkillFileTreeNode[] {
  const root: MutableDir = { name: "", path: "", dirs: new Map(), files: [] };
  const seen = new Set<string>();

  for (const raw of paths) {
    const clean = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const parts = clean.split("/").filter(Boolean);
    if (!parts.length) continue;

    let current = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i]!;
      const nextPath = current.path ? `${current.path}/${segment}` : segment;
      let child = current.dirs.get(segment);
      if (!child) {
        child = { name: segment, path: nextPath, dirs: new Map(), files: [] };
        current.dirs.set(segment, child);
      }
      current = child;
    }
    current.files.push({ name: parts[parts.length - 1]!, path: clean });
  }

  return toSortedNodes(root);
}

export function isCodeFile(path: string): boolean {
  return /\.(?:mjs|js|cjs|ts|mts|cts|py|sh|bash|zsh|fish|ps1|rb|pl|php|lua|json|yaml|yml)$/i.test(path);
}
