// NSIS can uninstall files as soon as it starts. Electron's final quit event follows the desktop's deferred cleanup.
export function patchNsisUpdater(source) {
  const anchor = "    var NsisUpdater = class extends BaseUpdater_12.BaseUpdater {";
  if (source.split(anchor).length !== 2) throw new Error("Expected one NSIS updater class to patch");
  return source.replace(anchor, `${anchor}
      quitAndInstall(isSilent = false, isForceRunAfter = false) {
        if (this.explicitQuitPending || this.quitAndInstallCalled) return;
        if (this.installerPath == null || this.downloadedUpdateHelper?.downloadedFileInfo == null) {
          this.dispatchError(new Error("No update filepath provided, can't quit and install"));
          return;
        }
        this.explicitQuitPending = true;
        this.autoInstallOnAppQuit = false;
        this.app.onQuit((exitCode) => {
          if (exitCode !== 0) return;
          require("electron").autoUpdater.emit("before-quit-for-update");
          this.install(isSilent, isSilent ? isForceRunAfter : this.autoRunAppAfterInstall);
        });
        this.app.quit();
      }`);
}
