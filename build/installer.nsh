; Windows per-user installs under %LOCALAPPDATA%\Programs can inherit an
; AppContainer package SID from %LOCALAPPDATA% without inheriting the
; ALL APPLICATION PACKAGES ACE (that ACE often exists on the parent with no
; (OI)(CI), so it never propagates). Electron's sandbox then refuses to start
; (install_dir_access.cc CHECK, 0x80000003) before any window or log appears.
; Granting both sandbox groups read+execute on the install root, inheritable,
; makes every fresh install and every electron-updater run (which re-runs the
; NSIS installer) repair the ACL.
; A failed grant aborts the install with a visible message: without the ACE
; Electron cannot start at all, so finishing the installer would only ship a
; launch that dies before any window. The message is a dialog rather than a
; detail line — the details pane is collapsed by default, so an unattended
; update would otherwise disappear without a trace — and /SD IDOK keeps a
; silent install from ever waiting for a person. icacls can also fail to
; launch at all, which leaves the error flag set instead of an exit code:
; clear the flag before each run, treat either a launch error or a nonzero
; exit code as failure, and report -1 for "could not be started".
!macro customInstall
  Push $0
  ClearErrors
  ExecWait `"$%SystemRoot%\System32\icacls.exe" "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX) /T /C` $0
  IfErrors 0 +2
    StrCpy $0 -1
  IntCmp $0 0 +3
    MessageBox MB_ICONSTOP|MB_OK "Failed to grant the Electron sandbox group ACLs on $INSTDIR (icacls exit code $0; -1 means icacls could not be started). Without them the app cannot start, so the install is stopped." /SD IDOK
    Abort
  ClearErrors
  ExecWait `"$%SystemRoot%\System32\icacls.exe" "$INSTDIR" /grant *S-1-15-2-2:(OI)(CI)(RX) /T /C` $0
  IfErrors 0 +2
    StrCpy $0 -1
  IntCmp $0 0 +3
    MessageBox MB_ICONSTOP|MB_OK "Failed to grant the Electron sandbox group ACLs on $INSTDIR (icacls exit code $0; -1 means icacls could not be started). Without them the app cannot start, so the install is stopped." /SD IDOK
    Abort
  Pop $0
!macroend
