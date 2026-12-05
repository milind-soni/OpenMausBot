; Windows install-root ACL repair — run for every install and every
; electron-updater run (updates re-run this NSIS installer), so the fix
; self-heals after each update.
;
; Why: Electron 43 (electron/shell/browser/win/install_dir_access.cc) aborts
; the process with STATUS_BREAKPOINT (0x80000003) at launch when the install
; directory's ACL carries an AppContainer package SID but no
; "ALL APPLICATION PACKAGES" entry — the sandbox token is then denied read
; access to its own executable tree. On some Windows 11 images the
; "ALL APPLICATION PACKAGES" ACE on %LOCALAPPDATA% carries no (OI)(CI), so it
; never propagates into %LOCALAPPDATA%\Programs\openmausbot, while an
; inherited AppContainer package SID does. The result is a silent no-op
; launch: no window, no dialog, no log file. milind-soni/OpenMausBot#8592.
;
; The two well-known SIDs below are ALL APPLICATION PACKAGES (S-1-15-2-1) and
; ALL RESTRICTED APPLICATION PACKAGES (S-1-15-2-2); Chromium's renderer and
; GPU sandbox need both to be able to read the install tree. (OI)(CI) makes
; new files inherit the ACE, so later updates stay healthy. icacls is in-box;
; granting RX on a per-user install needs no elevation. /T repairs files an
; older install left behind, /C keeps going past locked files.
;
; Not a substitute for --no-sandbox (which disables renderer isolation and
; does not survive shortcut recreation): the sandbox stays enabled.
;
; icacls is called by its full $SYSDIR path: a bare name would let an
; icacls.exe planted beside setup.exe (e.g. in Downloads) run first.

!macro customInstall
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX) /T /C'
  Pop $R0
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR" /grant *S-1-15-2-2:(OI)(CI)(RX) /T /C'
  Pop $R0
!macroend
