// Security: where a bot's tool may write a file it made. Only inside the bot's own folders (or its Local VM's workspace), by
// the real path of the folder written to, so a link on the way cannot lead outside; and never over a file that is there.
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";

import { guestWorkspaceToHost } from "./bot-attachment.ts";
import { VM_WORKSPACE_GUEST } from "./container-computer.ts";
import { canonicalRoots, containedBy, type BotFolders } from "./pages/bundle.ts";
import { inSecretFolder } from "./secret-folder.ts";

const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._ ()+@-]{0,99}$/;
const OUTSIDE = "Files can only be saved in your working folder. Pass a path inside it.";
const MAX_NUMBERED = 50;

export interface SaveTarget {
  /** The real folder written to, inside one of the bot's own. */
  dir: string;
  /** The file's name without its extension. */
  stem: string;
  /** The folder part of the path as the bot wrote it, so the saved path reads back the way it was asked. */
  shownDir: string;
}

/** Where `requested` may be saved, its missing folders made; or a sentence saying why it may not. A relative path is taken
 * from the bot's working folder, the first of its roots. */
export async function saveTarget(requested: string, folders: BotFolders, extensions: readonly string[]): Promise<SaveTarget | string> {
  const asked = requested.trim();
  const name = basename(asked);
  const extension = extname(name);
  if (!extensions.includes(extension.toLowerCase()) || !FILE_NAME.test(name)) {
    return `save_as must end in a plain file name (letters, digits, spaces, dots, dashes, underscores) with ${extensions.join(" or ")}.`;
  }
  const { roots, vmWorkspace } = await folders();
  const [working] = await canonicalRoots(roots);
  const allowed = await canonicalRoots(vmWorkspace ? [vmWorkspace, ...roots] : roots);
  const inVm = vmWorkspace ? guestWorkspaceToHost(asked, VM_WORKSPACE_GUEST, vmWorkspace) : null;
  const path = inVm ?? (isAbsolute(asked) ? resolve(asked) : working ? resolve(working, asked) : null);
  if (!path) return OUTSIDE;
  const inside = (real: string) => allowed.some((root) => containedBy(root, real)) && !inSecretFolder(real);

  // The nearest folder that exists decides, before any folder is made: nothing is ever created outside the bot's own.
  let existing = dirname(path);
  let real: string | null = null;
  while (real === null) {
    real = await realpath(existing).catch(() => null);
    if (real !== null) break;
    const parent = dirname(existing);
    if (parent === existing) return OUTSIDE;
    existing = parent;
  }
  if (!inside(real)) return OUTSIDE;
  try {
    await mkdir(dirname(path), { recursive: true });
  } catch {
    return `The folder for ${asked.slice(0, 200)} could not be made.`;
  }
  const dir = await realpath(dirname(path));
  if (!inside(dir)) return OUTSIDE;
  if (await lstat(join(dir, name)).then(() => true, () => false)) return `${asked.slice(0, 200)} already exists, choose another name.`;
  return { dir, stem: name.slice(0, name.length - extension.length), shownDir: asked.slice(0, asked.length - name.length) };
}

/** Puts `source` (bytes, or a file to copy) at the target with `extension` and answers the path the bot can use. Never
 * replaces a file: a name taken since the target was checked gets "-2", "-3", so a paid result is not thrown away. */
export async function placeFile(target: SaveTarget, extension: string, source: Buffer | string): Promise<string> {
  // Security: a clip can take minutes, and the bot may have swapped its folder for a link since it was checked.
  if (await realpath(target.dir).catch(() => null) !== target.dir) throw new Error(OUTSIDE);
  for (let attempt = 1; attempt <= MAX_NUMBERED; attempt += 1) {
    const name = `${target.stem}${attempt > 1 ? `-${attempt}` : ""}${extension}`;
    const path = join(target.dir, name);
    // Security: a name that is there, a dangling link included, is never opened. "wx" alone is not enough: on Windows it
    // follows a dangling link and creates the link's target.
    if (await lstat(path).then(() => true, () => false)) continue;
    const file = await open(path, "wx").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return null;
      throw error;
    });
    if (!file) continue;
    // A link put there since the check: nothing is written through it (nor is its target removed, which may not be
    // the file this open made), and the next name is tried.
    if (await lstat(path).then((info) => info.isSymbolicLink(), () => true)) {
      await file.close().catch(() => undefined);
      continue;
    }
    // The file opened must be in the folder checked: nothing is written through a folder swapped in the meantime.
    if (dirname(await realpath(path).catch(() => "")) !== target.dir) {
      await file.close().catch(() => undefined);
      await rm(path, { force: true });
      throw new Error(OUTSIDE);
    }
    try {
      await file.writeFile(typeof source === "string" ? createReadStream(source) : source);
      await file.close();
      return `${target.shownDir}${name}`;
    } catch (error) {
      await file.close().catch(() => undefined);
      await rm(path, { force: true });
      throw error;
    }
  }
  throw new Error(`no free name for ${target.stem}${extension}`);
}
