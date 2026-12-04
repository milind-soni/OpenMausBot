const PREFIX = "omb:engine-cli:";

export type EngineCliReasonCode =
  | "cli-not-installed"
  | "cli-not-installed-recheck"
  | "cli-not-found"
  | "cli-not-executable"
  | "cli-not-executable-recheck"
  | "cli-version-timeout"
  | "cli-version-check-failed"
  | "cli-version-empty"
  | "cli-version-empty-recheck"
  | "cli-version-permission"
  | "cli-version-slow"
  | "cli-version-no-report"
  | "cli-not-engine"
  | "cli-spawn-ename-toolong"
  | "working-folder-missing";

export interface EngineCliReasonParams {
  cli?: string;
  engineName?: string;
  seconds?: number;
  folder?: string;
}

export type ParsedEngineCliReason = { code: EngineCliReasonCode; params: EngineCliReasonParams };

const CODES: readonly EngineCliReasonCode[] = [
  "cli-not-installed",
  "cli-not-installed-recheck",
  "cli-not-found",
  "cli-not-executable",
  "cli-not-executable-recheck",
  "cli-version-timeout",
  "cli-version-check-failed",
  "cli-version-empty",
  "cli-version-empty-recheck",
  "cli-version-permission",
  "cli-version-slow",
  "cli-version-no-report",
  "cli-not-engine",
  "cli-spawn-ename-toolong",
  "working-folder-missing",
];

function enc(value: string): string {
  return encodeURIComponent(value);
}

function dec(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatEngineCliReason(code: EngineCliReasonCode, params: EngineCliReasonParams = {}): string {
  return [
    PREFIX + code,
    enc(params.cli ?? ""),
    enc(params.engineName ?? ""),
    params.seconds != null ? String(params.seconds) : "",
    enc(params.folder ?? ""),
  ].join("|");
}

function cliFromBackticks(text: string): string | undefined {
  const match = /^`([^`]+)`/.exec(text.trim());
  return match?.[1];
}

/** Older builds stored English sentences in `ProviderSnapshot.reason`; map them when possible. */
export function parseLegacyEngineCliReason(stored: string): ParsedEngineCliReason | null {
  const cli = cliFromBackticks(stored);
  const trimmed = stored.trim();
  if (/^`[^`]+` isn't installed, or isn't on this app's PATH\. Install it for the user running OpenMausBot or use Set CLI, then check again\.$/.test(trimmed) && cli) {
    return { code: "cli-not-installed-recheck", params: { cli } };
  }
  if (/^`[^`]+` isn't installed, or isn't on this app's PATH\.?$/.test(trimmed) && cli) {
    return { code: "cli-not-installed", params: { cli } };
  }
  if (/^`[^`]+` CLI not found$/.test(trimmed) && cli) {
    return { code: "cli-not-found", params: { cli } };
  }
  if (/^`[^`]+` isn't executable — check its file permissions$/.test(trimmed) && cli) {
    return { code: "cli-not-executable", params: { cli } };
  }
  if (/^`[^`]+` isn't executable\. Check its file permissions, then check again\.$/.test(trimmed) && cli) {
    return { code: "cli-not-executable-recheck", params: { cli } };
  }
  if (/^`[^`]+` could not run --version\. Check its file permissions\.$/.test(trimmed) && cli) {
    return { code: "cli-version-permission", params: { cli } };
  }
  const timeout8 = /^`([^`]+)` version check timed out after (\d+) seconds/.exec(trimmed);
  if (timeout8) return { code: "cli-version-timeout", params: { cli: timeout8[1], seconds: Number(timeout8[2]) } };
  const slow = /^`([^`]+)` took longer than (\d+) seconds to answer --version/.exec(trimmed);
  if (slow) return { code: "cli-version-slow", params: { cli: slow[1], seconds: Number(slow[2]) } };
  if (/^`[^`]+` version check failed\./.test(trimmed) && cli) {
    return { code: "cli-version-check-failed", params: { cli } };
  }
  if (/^`[^`]+` returned no version\. Check again\.$/.test(trimmed) && cli) {
    return { code: "cli-version-empty", params: { cli } };
  }
  if (/^`[^`]+` returned no version\. Check the configured executable/.test(trimmed) && cli) {
    return { code: "cli-version-empty-recheck", params: { cli } };
  }
  if (/^`[^`]+` could not report its version\./.test(trimmed) && cli) {
    return { code: "cli-version-no-report", params: { cli } };
  }
  const wrong = /^`([^`]+)` is not (.+)'s CLI:/.exec(trimmed);
  if (wrong) return { code: "cli-not-engine", params: { cli: wrong[1], engineName: wrong[2] } };
  if (/^`[^`]+` received too much launch data for Windows/.test(trimmed) && cli) {
    return { code: "cli-spawn-ename-toolong", params: { cli } };
  }
  const folder = /^This chat's working folder no longer exists: (.+)\. Choose another folder/.exec(trimmed);
  if (folder) return { code: "working-folder-missing", params: { folder: folder[1] } };
  if (trimmed === "Muse Code isn't installed on this computer.") {
    return { code: "cli-not-installed", params: { cli: "muse" } };
  }
  const mistral = /^Mistral Vibe isn't installed where .+ runs\./.exec(trimmed);
  if (mistral) return { code: "cli-not-installed-recheck", params: { cli: "mistral-vibe" } };
  return null;
}

export function parseEngineCliReason(stored: string): ParsedEngineCliReason | { legacy: string } {
  if (!stored.startsWith(PREFIX)) {
    const legacy = parseLegacyEngineCliReason(stored);
    return legacy ?? { legacy: stored };
  }
  const body = stored.slice(PREFIX.length);
  const [codeRaw, cliEnc = "", engineEnc = "", secondsRaw = "", folderEnc = ""] = body.split("|");
  if (!CODES.includes(codeRaw as EngineCliReasonCode)) return { legacy: stored };
  const params: EngineCliReasonParams = {};
  const cli = dec(cliEnc);
  if (cli) params.cli = cli;
  const engineName = dec(engineEnc);
  if (engineName) params.engineName = engineName;
  if (secondsRaw && /^\d+$/.test(secondsRaw)) params.seconds = Number(secondsRaw);
  const folder = dec(folderEnc);
  if (folder) params.folder = folder;
  return { code: codeRaw as EngineCliReasonCode, params };
}

const EN: Record<EngineCliReasonCode, (p: EngineCliReasonParams) => string> = {
  "cli-not-installed": (p) => `\`${p.cli}\` isn't installed, or isn't on this app's PATH`,
  "cli-not-installed-recheck": (p) => `\`${p.cli}\` isn't installed, or isn't on this app's PATH. Install it for the user running OpenMausBot or use Set CLI, then check again.`,
  "cli-not-found": (p) => `\`${p.cli}\` CLI not found`,
  "cli-not-executable": (p) => `\`${p.cli}\` isn't executable — check its file permissions`,
  "cli-not-executable-recheck": (p) => `\`${p.cli}\` isn't executable. Check its file permissions, then check again.`,
  "cli-version-timeout": (p) => `\`${p.cli}\` version check timed out after ${p.seconds ?? 8} seconds. Check it in a terminal on the server, then try again.`,
  "cli-version-check-failed": (p) => `\`${p.cli}\` version check failed. Run it with --version on the server to diagnose the installation, then check again.`,
  "cli-version-empty": (p) => `\`${p.cli}\` returned no version. Check again.`,
  "cli-version-empty-recheck": (p) => `\`${p.cli}\` returned no version. Check the configured executable with --version, then try again.`,
  "cli-version-permission": (p) => `\`${p.cli}\` could not run --version. Check its file permissions.`,
  "cli-version-slow": (p) => `\`${p.cli}\` took longer than ${p.seconds ?? 30} seconds to answer --version. The machine may be busy; check again.`,
  "cli-version-no-report": (p) => `\`${p.cli}\` could not report its version. Check that it starts in a terminal, then check again.`,
  "cli-not-engine": (p) => `\`${p.cli}\` is not ${p.engineName}'s CLI: it answered --version as another program.`,
  "cli-spawn-ename-toolong": (p) => `\`${p.cli}\` received too much launch data for Windows; update this provider or pass its prompt through stdin/a file`,
  "working-folder-missing": (p) => `This chat's working folder no longer exists: ${p.folder}. Choose another folder in the bot's settings, or create it again.`,
};

/** English text for logs, dev reports, and agent hints. */
export function describeEngineCliReason(stored: string): string {
  const parsed = parseEngineCliReason(stored);
  if ("legacy" in parsed) return parsed.legacy;
  return EN[parsed.code](parsed.params);
}