/** Why an engine's CLI check failed, as a code the desktop app translates. The server keeps sending the English
 * sentence in `reason` (routine reports, phones, channels and older apps read it); this rides alongside it. */
export type EngineCliReasonCode =
  | "cli-not-installed-recheck"
  | "cli-not-found"
  | "cli-not-executable-recheck"
  | "cli-version-timeout"
  | "cli-version-check-failed"
  | "cli-version-empty"
  | "cli-version-empty-recheck"
  | "cli-version-permission"
  | "cli-version-slow"
  | "cli-version-no-report"
  | "cli-not-engine";

export interface EngineCliReasonParams {
  cli?: string;
  engineName?: string;
  seconds?: number;
}

export interface EngineCliReason {
  code: EngineCliReasonCode;
  params: EngineCliReasonParams;
}
