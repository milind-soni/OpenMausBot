export function insideFolder(child: string, parent: string, platform?: string): boolean;
export function moveLending(input: {
  state?: { enabled?: boolean; folders?: Array<{ path: string; write?: boolean }>; terminal?: boolean; problem?: string } | null;
  paused?: boolean; folders?: string[]; home?: string | null; platform?: string;
}): { paused: boolean; folderLent: boolean; terminal: boolean };
/** The folder as the person reads it: "~/code/app" under their home folder on macOS and Linux; anything else as it is. */
export function shownFolder<T extends string | null>(folder: T, home: string, platform?: string): T;
export function folderName(folder: unknown): string | null;
