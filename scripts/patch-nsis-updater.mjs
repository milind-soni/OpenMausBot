// NSIS can uninstall files as soon as it starts. Electron's final quit event follows the desktop's deferred cleanup.
export function patchNsisUpdater(source) {
  const anchor = "    var NsisUpdater = class extends BaseUpdater_12.BaseUpdater {";
  if (source.split(anchor).length !== 2) throw new Error("Expected one NSIS updater class to patch");
  return source.replace(anchor, `${anchor}
      quitAndInstall(isSilent = false, isForceRunAfter = false) {
        if (this.quitAndInstallCalled) return;
        if (this.installerPath == null || this.downloadedUpdateHelper?.downloadedFileInfo == null) {
          this.dispatchError(new Error("No update filepath provided, can't quit and install"));
          return;
        }
        // A person-cancelled quit never reaches Electron's quit event, so the request stays re-armable: another call re-requests the quit instead of being swallowed.
        this.installOnQuitArgs = [isSilent, isSilent ? isForceRunAfter : this.autoRunAppAfterInstall];
        this.autoInstallOnAppQuit = false;
        if (!this.installOnQuitArmed) {
          this.installOnQuitArmed = true;
          this.app.onQuit((exitCode) => {
            this.installOnQuitArmed = false;
            if (exitCode !== 0) return;
            require("electron").autoUpdater.emit("before-quit-for-update");
            this.install(...this.installOnQuitArgs);
          });
        }
        this.app.quit();
      }`);
}
