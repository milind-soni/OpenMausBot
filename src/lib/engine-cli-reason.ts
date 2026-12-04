import type { LocaleKey } from "@/locales";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import {
  parseEngineCliReason,
  type EngineCliReasonCode,
  type EngineCliReasonParams,
} from "../../shared/engine-cli-reason.ts";

const MESSAGE_KEY: Record<EngineCliReasonCode, LocaleKey> = {
  "cli-not-installed": "engineCliReason.cliNotInstalled",
  "cli-not-installed-recheck": "engineCliReason.cliNotInstalledRecheck",
  "cli-not-found": "engineCliReason.cliNotFound",
  "cli-not-executable": "engineCliReason.cliNotExecutable",
  "cli-not-executable-recheck": "engineCliReason.cliNotExecutableRecheck",
  "cli-version-timeout": "engineCliReason.cliVersionTimeout",
  "cli-version-check-failed": "engineCliReason.cliVersionCheckFailed",
  "cli-version-empty": "engineCliReason.cliVersionEmpty",
  "cli-version-empty-recheck": "engineCliReason.cliVersionEmptyRecheck",
  "cli-version-permission": "engineCliReason.cliVersionPermission",
  "cli-version-slow": "engineCliReason.cliVersionSlow",
  "cli-version-no-report": "engineCliReason.cliVersionNoReport",
  "cli-not-engine": "engineCliReason.cliNotEngine",
  "cli-spawn-ename-toolong": "engineCliReason.cliSpawnEnameToolong",
  "working-folder-missing": "engineCliReason.workingFolderMissing",
};

function paramsForLocale(params: EngineCliReasonParams, appName: string): Record<string, string | number> {
  const out: Record<string, string | number> = { app: appName };
  if (params.cli) out.cli = params.cli;
  if (params.engineName) out.engineName = params.engineName;
  if (params.folder) out.folder = params.folder;
  if (params.seconds != null) out.seconds = params.seconds;
  return out;
}

/** Localized provider / runtime text when the server sent a known engine CLI reason. */
export function formatEngineCliReasonForLocale(stored: string, appName = productName()): string {
  const parsed = parseEngineCliReason(stored);
  if ("legacy" in parsed) return parsed.legacy;
  return t(MESSAGE_KEY[parsed.code], paramsForLocale(parsed.params, appName));
}