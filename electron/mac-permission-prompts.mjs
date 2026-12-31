// Persistent macOS opt-out for Accessibility and Screen Recording permission prompts.
import fs from "node:fs";
import path from "node:path";

export const MAC_PERMISSION_PROMPTS_DISABLED_CODE = "permission-prompts-disabled";
export const MAC_PERMISSION_PROMPTS_DISABLED_MESSAGE =
  "macOS Accessibility and Screen Recording permission prompts are turned off in Settings.";

export function createMacPermissionPrompts({ file }) {
  const resolveFile = typeof file === "function" ? file : () => file;

  function disabled() {
    try {
      const parsed = JSON.parse(fs.readFileSync(resolveFile(), "utf8"));
      return parsed?.disabled === true;
    } catch {
      return false;
    }
  }

  function setDisabled(value) {
    const next = value === true;
    try {
      const target = resolveFile();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify({ disabled: next }));
    } catch {
      // If userData is unwritable, keep going without throwing during a UI toggle.
    }
    return next;
  }

  return { disabled, setDisabled };
}
