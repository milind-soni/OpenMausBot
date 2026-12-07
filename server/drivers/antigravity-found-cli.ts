// Google's installer and Homebrew put the Antigravity CLI on PATH as `agy` (`agy.exe` on Windows); the archive this
// app installs names it `antigravity`.
import { open, realpath } from "node:fs/promises";

export function foundAntigravityCliNames(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? ["agy.exe"] : ["agy", "antigravity"];
}

const COMPILED = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal
] as const;

/** Whether `path` is a compiled program outside any app bundle, told from its bytes without starting it. The Antigravity
 * editor's own `agy` and `antigravity` launchers are scripts or live inside its app, and starting one opens the editor. */
export async function compiledProgramOutsideApp(path: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    const real = await realpath(path);
    if (/\.app[\\/]/iu.test(real)) return false;
    const handle = await open(real, "r");
    try {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0);
      if (bytesRead < 2) return false;
      if (platform === "win32") return buffer[0] === 0x4d && buffer[1] === 0x5a;
      return bytesRead === 4 && COMPILED.some((magic) => magic.every((byte, index) => buffer[index] === byte));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}
