// Optional Linux integration test with makensis and Wine. The fixture has no install payload or app data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const wine = process.env.OMB_NSIS_TEST_WINE;
test("setup exits instead of closing a live app, then proceeds once it has exited", {
  skip: process.platform !== "linux" || !wine,
  timeout: 150_000,
}, t => {
  const dir = mkdtempSync(join(tmpdir(), "omb-installer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const require = createRequire(import.meta.url);
  const builder = createRequire(require.resolve("electron-builder"));
  const templates = join(dirname(builder.resolve("app-builder-lib/package.json")), "templates/nsis/include");
  const script = fileURLToPath(new URL("../build/installer.nsh", import.meta.url));
  const compile = (name, body) => {
    const file = join(dir, name + ".nsi");
    writeFileSync(file, `Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "Installer test"
OutFile "${name}.exe"
${body}`);
    execFileSync("makensis", ["-WX", "-V2", file], { cwd: dir, timeout: 15_000, encoding: "utf8" });
  };
  compile("check-exit", `!addincludedir "${templates}"
!include "${script}"
!include "LogicLib.nsh"
!include "allowOnlyOneInstallerInstance.nsh"
!define APP_EXECUTABLE_FILENAME "OpenMausBot.exe"
LangString appCannotBeClosed 1033 "Please close the app first."
Section
  !insertmacro CHECK_APP_RUNNING
  SetErrorLevel 0
SectionEnd`);
  compile("OpenMausBot", String.raw`Section
  ClearErrors
  ExecWait '"$EXEDIR\check-exit.exe" /S --updated' $0
  IfErrors failed
  FileOpen $1 "$EXEDIR\alive.txt" w
  FileWrite $1 "$0"
  FileClose $1
  SetErrorLevel 0
  Quit
  failed:
  SetErrorLevel 2
SectionEnd`);
  const run = name => execFileSync(wine, [join(dir, name + ".exe"), "/S"], { timeout: 60_000 });
  run("OpenMausBot");
  assert.equal(readFileSync(join(dir, "alive.txt"), "utf8"), "1");
  run("check-exit");
});
