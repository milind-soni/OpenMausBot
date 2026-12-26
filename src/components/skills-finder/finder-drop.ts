export type DroppedSkillPayload =
  | { kind: "archive"; archiveBase64: string; filename: string }
  | { kind: "files"; files: Array<{ path: string; base64: string; executable?: boolean }> };

interface FsEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (file: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (cb: (entries: FsEntryLike[]) => void, err?: (e: unknown) => void) => void };
}

async function bytesToBase64(buffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function readEntryFile(entry: FsEntryLike): Promise<File | null> {
  return new Promise((resolve) => {
    if (!entry.file) return resolve(null);
    entry.file((file) => resolve(file), () => resolve(null));
  });
}

async function readAllDirectoryEntries(entry: FsEntryLike): Promise<FsEntryLike[]> {
  if (!entry.createReader) return [];
  const reader = entry.createReader();
  const out: FsEntryLike[] = [];
  for (;;) {
    const batch = await new Promise<FsEntryLike[]>((resolve) => {
      reader.readEntries((items) => resolve(items), () => resolve([]));
    });
    if (!batch.length) break;
    out.push(...batch);
  }
  return out;
}

/** Hidden, but they say that a folder is a plugin and which servers it brings. */
const PLUGIN_ENTRIES = new Set([".claude-plugin", ".mcp.json"]);

async function walkEntry(
  entry: FsEntryLike,
  prefix: string,
  out: Array<{ path: string; file: File }>,
  depth = 0,
): Promise<void> {
  if (depth > 8 || out.length > 400) return;
  if ((entry.name.startsWith(".") && !PLUGIN_ENTRIES.has(entry.name)) || entry.name === "node_modules" || entry.name === "__pycache__") return;
  const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile) {
    const file = await readEntryFile(entry);
    if (file) out.push({ path: rel, file });
    return;
  }
  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    for (const child of children) {
      await walkEntry(child, rel, out, depth + 1);
    }
  }
}

export async function readDropEventPayloads(dataTransfer: DataTransfer): Promise<DroppedSkillPayload[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries: FsEntryLike[] = [];
  for (const item of items) {
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FsEntryLike | null }).webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }

  const collected: Array<{ path: string; file: File }> = [];
  if (entries.length > 0) {
    for (const entry of entries) {
      await walkEntry(entry, "", collected, 0);
    }
  } else {
    for (const file of Array.from(dataTransfer.files ?? [])) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      collected.push({ path: rel, file });
    }
  }
  return buildPayloadsFromCollected(collected);
}

export async function readFileListPayloads(list: FileList | readonly File[] | null): Promise<DroppedSkillPayload[]> {
  if (!list) return [];
  const collected = Array.from(list).map((file) => ({
    path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    file,
  }));
  return buildPayloadsFromCollected(collected);
}

async function buildPayloadsFromCollected(collected: Array<{ path: string; file: File }>): Promise<DroppedSkillPayload[]> {
  if (!collected.length) return [];
  const payloads: DroppedSkillPayload[] = [];
  const regularFiles: Array<{ path: string; base64: string; executable?: boolean }> = [];

  for (const item of collected) {
    if (/\.(?:zip|skill)$/i.test(item.file.name)) {
      payloads.push({
        kind: "archive",
        filename: item.file.name,
        archiveBase64: await bytesToBase64(await item.file.arrayBuffer()),
      });
    } else {
      regularFiles.push({
        path: item.path,
        base64: await bytesToBase64(await item.file.arrayBuffer()),
        executable: /\.(?:mjs|js|cjs|ts|mts|cts|sh|bash|zsh|fish|py|rb|pl|php|lua|ps1)$/i.test(item.file.name),
      });
    }
  }
  if (regularFiles.length > 0) {
    payloads.push({ kind: "files", files: regularFiles });
  }
  return payloads;
}

export function classifyPastedText(raw: string): { kind: "source"; source: string } | { kind: "markdown"; text: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const singleLine = !trimmed.includes("\n");
  if (
    singleLine
    && (
      /^(?:https?:\/\/)?(?:github\.com|raw\.githubusercontent\.com|skills\.sh)\//i.test(trimmed)
      || /^(?:(?:npx|pnpx|bunx|pnpm\s+dlx)\s+(?:-y\s+)?skills|skills)\s+(?:add|install|use)\s+/i.test(trimmed)
      || /^[\w.-]+\/[\w.-]+(?:@[a-z0-9-]+)?$/i.test(trimmed)
    )
  ) {
    return { kind: "source", source: trimmed };
  }
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(trimmed) || /^#\s+\S/m.test(trimmed)) {
    return { kind: "markdown", text: trimmed };
  }
  return null;
}
