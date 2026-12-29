import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { desktopCheckScript } from "./vps-desktop-check.ts";

const HEALTHY = '{"schema_version":"1","overall":"ok","checks":[]}';
const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

function check(calls: Partial<Record<"version" | "status" | "health_report" | "get_desktop_state", string>> = {}, edit = (script: string) => script) {
  const folder = mkdtempSync(join(tmpdir(), "omb-vps-check-"));
  folders.push(folder);
  const driver = join(folder, "it's a driver");
  const lines = {
    version: "echo 'cua-driver 9.9.9'", status: "echo running; echo 'a harmless warning' >&2",
    health_report: `echo '${HEALTHY}'`, get_desktop_state: "echo PICTURE", ...calls,
  };
  writeFileSync(driver, `#!/bin/sh
case "$1 $2" in
  "--version "*) ${lines.version} ;;
  "status --socket") [ "$3" = /run/cua.sock ] || exit 9; ${lines.status} ;;
  "call health_report") [ "$3 $4 $5" = "{} --socket /run/cua.sock" ] || exit 9; ${lines.health_report} ;;
  "call get_desktop_state") [ "$3 $4 $5" = "{} --socket /run/cua.sock" ] || exit 9; ${lines.get_desktop_state} ;;
  *) exit 9 ;;
esac
`);
  chmodSync(driver, 0o755);
  const ran = spawnSync("/bin/sh", ["-c", edit(desktopCheckScript(driver, "/run/cua.sock", "9.9.9"))], { encoding: "utf8" });
  return { code: ran.status, stdout: ran.stdout.trim(), stderr: ran.stderr.trim() };
}

describe.skipIf(process.platform !== "linux")("the VPS desktop check, run by a real shell", () => {
  it("answers with the health report alone: no version, no status and no picture crosses the link", () => {
    expect(check()).toEqual({ code: 0, stdout: HEALTHY, stderr: "" });
  });

  it("stops at another driver version before it asks the driver anything", () => {
    expect(check({ version: "echo 'cua-driver 1.0.0'", status: "echo asked >&2; exit 3" }))
      .toEqual({ code: 1, stdout: "", stderr: "unexpected Cua Driver version" });
  });

  it.each(["failed", "unknown"])("asks for no picture when the report says %s, and blames the report", (overall) => {
    expect(check({ health_report: `echo '{"schema_version":"1","overall":"${overall}","checks":[]}'`, get_desktop_state: "echo asked >&2; exit 3" }))
      .toEqual({ code: 1, stdout: "", stderr: "the Cua health report is neither ok nor degraded" });
  });

  it("reads a report spread over several lines", () => {
    const report = JSON.stringify({ schema_version: "1", overall: "degraded", checks: [] }, null, 2);
    expect(check({ health_report: `echo '${report}'` })).toEqual({ code: 0, stdout: report, stderr: "" });
  });

  it.each(["version", "status", "health_report", "get_desktop_state"] as const)("fails with the driver's own words when %s fails", (call) => {
    expect(check({ [call]: `echo 'no ${call} today' >&2; exit 7` })).toMatchObject({ code: 7, stderr: `no ${call} today` });
  });

  it.each(["version", "status", "health_report", "get_desktop_state"] as const)("names %s when it fails without a word", (call) => {
    expect(check({ [call]: "exit 7" })).toMatchObject({ code: 7, stderr: `Cua Driver ${call} exited 7` });
  });

  it("ends a driver that never answers at that call's own limit", () => {
    const hung = check({ status: "exec sleep 60" }, (script) => script.replace("step status 10", "step status 0.2"));
    expect(hung).toEqual({ code: 124, stdout: "", stderr: "Cua Driver status timed out" });
  });
});
