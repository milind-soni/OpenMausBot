import { CUA_DRIVER_VERSION, CUA_EXECUTABLE, CUA_SOCKET, cuaExecArgs } from "./container-computer.ts";

const STEP_SECONDS = { version: 10, status: 10, health: 15, screen: 20 } as const;
export const DESKTOP_CHECK_TIMEOUT_MS = Object.values(STEP_SECONDS).reduce((total, seconds) => total + seconds, 0) * 1_000;

const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** One `docker exec` costs about ten round trips over SSH, so the four driver calls share one. The first that fails or
 * outlasts its limit ends the script with its own words on stderr; stdout is the health report alone. */
export function desktopCheckScript(driver = CUA_EXECUTABLE, socket = CUA_SOCKET, version = CUA_DRIVER_VERSION): string {
  const cua = quote(driver), at = `--socket ${quote(socket)}`;
  return [
    "exec 3>&1",
    "step() {",
    "  name=$1; limit=$2; shift 2",
    '  said=$(timeout -k 1 "$limit" "$@" 2>&1 >&3); code=$?',
    '  [ "$code" -eq 0 ] && return',
    '  [ "$code" -eq 124 ] && said="Cua Driver $name timed out"',
    `  printf '%s\\n' "\${said:-Cua Driver $name exited $code}" >&2`,
    '  exit "$code"',
    "}",
    `found=$(step version ${STEP_SECONDS.version} ${cua} --version 3>&1) || exit`,
    `[ "$found" = ${quote(`cua-driver ${version}`)} ] || { echo 'unexpected Cua Driver version' >&2; exit 1; }`,
    `step status ${STEP_SECONDS.status} ${cua} status ${at} 3>/dev/null`,
    `report=$(step health_report ${STEP_SECONDS.health} ${cua} call health_report '{}' ${at} 3>&1) || exit`,
    `case $(printf '%s' "$report" | tr -d '[:space:]') in`,
    `  *'"overall":"ok"'* | *'"overall":"degraded"'*) ;;`,
    "  *) echo 'the Cua health report is neither ok nor degraded' >&2; exit 1 ;;",
    "esac",
    `step get_desktop_state ${STEP_SECONDS.screen} ${cua} call get_desktop_state '{}' ${at} 3>/dev/null`,
    `printf '%s\\n' "$report"`,
  ].join("\n");
}

export function desktopCheckArgs(container: string): string[] {
  return cuaExecArgs(["-c", desktopCheckScript()], { container, program: "/bin/sh" });
}

export function assertHealthyDesktop(healthReport: string): void {
  const report = JSON.parse(healthReport) as { schema_version?: string; overall?: string; checks?: unknown[] };
  if (report.schema_version !== "1" || !Array.isArray(report.checks) || (report.overall !== "ok" && report.overall !== "degraded")) {
    throw new Error(`Cua health report is ${report.overall ?? "invalid"}`);
  }
}
