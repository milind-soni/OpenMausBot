; The app alone decides whether it can quit while its server holds new chats.
; This replaces electron-builder's process check in setup and uninstall, including
; a shell launch without command-line flags. Never send a close request.
!macro customCheckAppRunning
  System::Store S
  omb_check:
    System::Call 'kernel32::GetTickCount() i.r6'
    ; PROCESSENTRY32W in electron-builder's 32-bit Unicode NSIS process.
    System::Alloc 556
    Pop $0
    StrCmp $0 0 omb_busy
    System::Call '*$0(i 556)'

  omb_snapshot:
    System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r1'
    StrCmp $1 -1 omb_free
    System::Call 'kernel32::Process32FirstW(p r1, p r0) i.r2'
    StrCmp $2 0 omb_close

  omb_process:
    System::Call '*$0(i, i, i.r3, i, i, i, i, i, i, &w260.r4)'
    StrCmp $4 "${APP_EXECUTABLE_FILENAME}" omb_wait
    System::Call 'kernel32::Process32NextW(p r1, p r0) i.r2 ?e'
    Pop $5
    StrCmp $2 0 0 omb_process
    ; Only ERROR_NO_MORE_FILES proves that the snapshot was fully examined.
    StrCmp $5 18 omb_clear omb_close

  omb_wait:
    System::Call 'kernel32::CloseHandle(p r1)'
    System::Call 'kernel32::GetTickCount() i.r5'
    IntOp $5 $5 - $6
    IntOp $5 30000 - $5
    IntCmp $5 0 omb_free omb_free 0
    ; SYNCHRONIZE only. A matching process may exit before OpenProcess (87).
    System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r3) p.r1 ?e'
    Pop $2
    StrCmp $1 0 0 omb_open
    StrCmp $2 87 omb_snapshot omb_free
  omb_open:
    System::Call 'kernel32::WaitForSingleObject(p r1, i r5) i.r2'
    System::Call 'kernel32::CloseHandle(p r1)'
    ; Re-enumerate after exit to cover children and a newly opened instance.
    StrCmp $2 0 omb_snapshot omb_free

  omb_close:
    System::Call 'kernel32::CloseHandle(p r1)'
  omb_free:
    System::Free $0
  omb_busy:
    IfSilent omb_cancel
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" IDRETRY omb_check
  omb_cancel:
    SetErrorLevel 1
    Quit

  omb_clear:
    System::Call 'kernel32::CloseHandle(p r1)'
    System::Free $0
    System::Store L
!macroend
