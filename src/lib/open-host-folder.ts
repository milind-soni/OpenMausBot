import { REVEALABLE_PATH } from "./reveal-host-path";

type OpenFolder = NonNullable<NonNullable<Window["ogb"]>["openFolder"]>;

/** The desktop's Open folder; absent in a browser and for a window connected to another computer. */
export function openFolderBridge(): OpenFolder | undefined {
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  return ogb?.remoteClient?.active ? undefined : ogb?.openFolder;
}

export function canOpenHostFolder(folderPath: string, open: OpenFolder | undefined = openFolderBridge()): boolean {
  return Boolean(open) && REVEALABLE_PATH.test(folderPath);
}

export type OpenHostFolderResult = "opened" | "missing" | "failed" | "unavailable";

/** Opens a folder of this computer in Finder or the file manager. */
export async function openHostFolder(folderPath: string, open: OpenFolder | undefined = openFolderBridge()): Promise<OpenHostFolderResult> {
  if (!open || !REVEALABLE_PATH.test(folderPath)) return "unavailable";
  try {
    const result = await open(folderPath);
    if (result === "opened") return "opened";
    if (result === "missing") return "missing";
    return "failed";
  } catch {
    return "failed";
  }
}
