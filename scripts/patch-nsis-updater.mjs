// NSIS in electron-updater 6.8.9 reports success while the launch is pending.
// Ordinary quit also calls install(), so handle failures there and only request
// a quit from the explicit restart path.
export function patchNsisUpdater(source) {
  function replace(before, after) {
    const count = source.split(before).length - 1;
    if (count !== 1) throw new Error(`Expected one NSIS updater site to patch, found ${count}: ${before.slice(0, 80)}`);
    source = source.replace(before, after);
  }

  replace(
    `        return await this._verifyUpdateCodeSignature(Array.isArray(publisherName) ? publisherName : [publisherName], tempUpdateFile);
      }
      doInstall(options) {`,
    `        return await this._verifyUpdateCodeSignature(Array.isArray(publisherName) ? publisherName : [publisherName], tempUpdateFile);
      }
      quitAndInstall(isSilent = false, isForceRunAfter = false) {
        this.quitAndInstallWhenReady(isSilent, isForceRunAfter);
      }
      quitAndInstallWhenReady(isSilent, isForceRunAfter, beforeQuit) {
        if (this.quitAndInstallCalled) return;
        const launch = this.install(isSilent, isSilent ? isForceRunAfter : this.autoRunAppAfterInstall);
        if (!launch) {
          this.quitAndInstallCalled = false;
          return;
        }
        this.pendingWindowsInstall = true;
        launch.then((started) => {
          if (!started) return;
          setImmediate(() => {
            if (beforeQuit && !beforeQuit()) return;
            require("electron").autoUpdater.emit("before-quit-for-update");
            this.app.quit();
          });
        });
      }
      doInstall(options) {`,
  );
  replace(
    `        const callUsingElevation = () => {
          this.spawnLog(path2.join(process.resourcesPath, "elevate.exe"), [installerPath].concat(args)).catch((e) => this.dispatchError(e));
        };
        if (options.isAdminRightsRequired) {
          this._logger.info("isAdminRightsRequired is set to true, run installer using elevate.exe");
          callUsingElevation();
          return true;
        }
        this.spawnLog(installerPath, args).catch((e) => {
          const errorCode = e.code;
          this._logger.info(\`Cannot run installer: error code: \${errorCode}, error message: "\${e.message}", will be executed again using elevate if EACCES, and will try to use electron.shell.openItem if ENOENT\`);
          if (errorCode === "UNKNOWN" || errorCode === "EACCES") {
            callUsingElevation();
          } else if (errorCode === "ENOENT") {
            require("electron").shell.openPath(installerPath).catch((err) => this.dispatchError(err));
          } else {
            this.dispatchError(e);
          }
        });
        return true;
`,
    `        const elevate = () => this.spawnLog(path2.join(process.resourcesPath, "elevate.exe"), [installerPath].concat(args));
        const launch = async () => {
          if (options.isAdminRightsRequired) return elevate();
          try {
            return await this.spawnLog(installerPath, args);
          } catch (error) {
            if (error.code === "UNKNOWN" || error.code === "EACCES") return elevate();
            if (error.code !== "ENOENT") throw error;
            const failure = await require("electron").shell.openPath(installerPath);
            if (failure) throw new Error(failure);
            return true;
          }
        };
        return launch().catch((error) => {
          this.quitAndInstallCalled = false;
          this.pendingWindowsInstall = false;
          this.dispatchError(error);
          return false;
        });
`,
  );
  return source;
}
