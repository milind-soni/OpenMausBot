; Windows per-user installs under %LOCALAPPDATA%\Programs can inherit an
; AppContainer package SID from %LOCALAPPDATA% without inheriting the
; ALL APPLICATION PACKAGES ACE (that ACE often exists on the parent with no
; (OI)(CI), so it never propagates). Electron's sandbox then refuses to start
; (install_dir_access.cc CHECK, 0x80000003) before any window or log appears.
; Granting both sandbox groups read+execute on the install root, inheritable,
; makes every fresh install and every electron-updater run (which re-runs the
; NSIS installer) repair the ACL.
; A failed grant aborts the install with a message: without the ACE Electron
; cannot start at all, so finishing the installer would only ship a launch
; that dies before any window.
!macro customInstall
  Push $0
  ExecWait `icacls "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX) /T /C` $0
  IntCmp $0 0 +3
    DetailPrint `Failed to grant the Electron sandbox group ACLs on "$INSTDIR" (icacls exit code $0).`
    Abort
  ExecWait `icacls "$INSTDIR" /grant *S-1-15-2-2:(OI)(CI)(RX) /T /C` $0
  IntCmp $0 0 +3
    DetailPrint `Failed to grant the Electron sandbox group ACLs on "$INSTDIR" (icacls exit code $0).`
    Abort
  Pop $0
!macroend
