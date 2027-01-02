/** Why an engine's CLI check failed, as a code the desktop app translates. The server keeps sending the English
 * sentence in `reason` (routine reports, phones, channels and older apps read it); this rides alongside it. */
export const ENGINE_CLI_REASON_CODES = [
  "cli-not-installed-recheck",
  "cli-not-found",
  "cli-not-executable-recheck",
  "cli-outside-box-mounts",
  "cli-version-timeout",
  "cli-version-check-failed",
  "cli-version-empty",
  "cli-version-empty-recheck",
  "cli-version-permission",
  "cli-version-slow",
  "cli-version-no-report",
  "cli-not-engine",
  "cli-test-output-limit",
  "cli-test-exit-error",
] as const;

export type EngineCliReasonCode = (typeof ENGINE_CLI_REASON_CODES)[number];

export interface EngineCliReasonParams {
  cli?: string;
  command?: "info";
  engineName?: string;
  seconds?: number;
  kilobytes?: number;
  exitCode?: string;
  detail?: string;
  roots?: string;
}

export interface EngineCliReason {
  code: EngineCliReasonCode;
  params: EngineCliReasonParams;
}
