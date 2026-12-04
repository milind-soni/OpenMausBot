import type { SkillScanWarningCode } from "../../shared/skill-md";
import { parseSkillScanWarning } from "../../shared/skill-md";
import type { LocaleKey } from "@/locales";
import { t } from "@/lib/i18n";

const MESSAGE_KEY: Record<SkillScanWarningCode, LocaleKey> = {
  "base64-blob": "skills.scanWarning.base64Blob",
  "curl-pipe-sh": "skills.scanWarning.curlPipeSh",
  "invisible-unicode": "skills.scanWarning.invisibleUnicode",
};

export function formatSkillScanWarningForLocale(stored: string): string {
  const parsed = parseSkillScanWarning(stored);
  if ("legacy" in parsed) return parsed.legacy;
  const text = t(MESSAGE_KEY[parsed.code]);
  return parsed.path ? `${parsed.path}: ${text}` : text;
}

export function joinSkillScanWarnings(warnings: readonly string[]): string {
  return warnings.map((warning) => formatSkillScanWarningForLocale(warning)).join(" · ");
}