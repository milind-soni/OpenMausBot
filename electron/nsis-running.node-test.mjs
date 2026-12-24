// Optional Linux integration test with makensis and Wine. The fixture has no install payload or app data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const wine = process.env.OMB_NSIS_TEST_WINE;
test("setup waits for the target executable and its hard links, but ignores another installation", {
  skip: process.platform !== "linux" || !wine,
  timeout: 240_000,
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
  const util = readFileSync(join(templates, "installUtil.nsh"), "utf8");
  const registryHelpers = util.slice(util.indexOf("Function GetInQuotes"), util.indexOf("Var /GLOBAL isTryToKeepShortcuts"));
  compile("check-exit", `!addincludedir "${templates}"
!include "${script}"
!include "LogicLib.nsh"
!include "allowOnlyOneInstallerInstance.nsh"
!define APP_EXECUTABLE_FILENAME "OpenMausBot.exe"
!define INSTALL_REGISTRY_KEY "Software\\OMB-NSIS-test-${process.pid}"
!define UNINSTALL_REGISTRY_KEY "\${INSTALL_REGISTRY_KEY}"
Var installMode
${registryHelpers}
LangString appCannotBeClosed 1033 "Please close the app first."
Section
  StrCpy $installMode "CurrentUser"
  StrCpy $INSTDIR "$EXEDIR\\target"
  IfFileExists "$EXEDIR\\registered" 0 check
  WriteRegStr HKCU "\${INSTALL_REGISTRY_KEY}" InstallLocation "$EXEDIR\\other install"
  check:
  !insertmacro CHECK_APP_RUNNING
  SetErrorLevel 0
SectionEnd`);
  compile("OpenMausBot", String.raw`Section
  ClearErrors
  ExecWait '"$EXEDIR\..\check-exit.exe" /S --updated' $0
  IfErrors failed
  DeleteRegKey HKCU "Software\OMB-NSIS-test-${process.pid}"
  FileOpen $1 "$EXEDIR\alive.txt" w
  FileWrite $1 "$0"
  FileClose $1
  SetErrorLevel 0
  Quit
  failed:
  SetErrorLevel 2
SectionEnd`);
  const run = name => execFileSync(wine, [join(dir, name + ".exe"), "/S"], { timeout: 60_000 });
  const other = join(dir, "other install");
  mkdirSync(other);
  copyFileSync(join(dir, "OpenMausBot.exe"), join(other, "OpenMausBot.exe"));
  const target = join(dir, "target");
  mkdirSync(target);
  copyFileSync(join(dir, "OpenMausBot.exe"), join(target, "OpenMausBot.exe"));
  run("other install/OpenMausBot");
  assert.equal(readFileSync(join(other, "alive.txt"), "utf8"), "0");
  writeFileSync(join(dir, "registered"), "");
  run("other install/OpenMausBot");
  assert.equal(readFileSync(join(other, "alive.txt"), "utf8"), "1", "registered installation");
  rmSync(join(dir, "registered"));
  rmSync(join(target, "OpenMausBot.exe"));
  run("other install/OpenMausBot");
  assert.equal(readFileSync(join(other, "alive.txt"), "utf8"), "0", "first install");
  copyFileSync(join(dir, "OpenMausBot.exe"), join(target, "OpenMausBot.exe"));
  const alias = join(dir, "alias");
  mkdirSync(alias);
  linkSync(join(target, "OpenMausBot.exe"), join(alias, "OpenMausBot.exe"));
  run("alias/OpenMausBot");
  assert.equal(readFileSync(join(alias, "alive.txt"), "utf8"), "1");
  run("target/OpenMausBot");
  assert.equal(readFileSync(join(target, "alive.txt"), "utf8"), "1");
  run("check-exit");
});
