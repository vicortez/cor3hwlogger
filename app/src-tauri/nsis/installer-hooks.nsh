!macro NSIS_HOOK_PREINSTALL
  DetailPrint "Checking if HwLogger service needs to be paused during installation..."
  nsExec::ExecToLog 'sc.exe query "HwLogger"'
  Pop $0
  ${If} $0 == 0
    DetailPrint "Stopping HwLogger service before replacing application files..."
    nsExec::ExecToLog 'net stop "HwLogger"'
    Sleep 1500
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "HwLogger application files installed. Manage or update the background service from the Service tab."
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "Preserving C:\ProgramData\HwLogger historical telemetry database."
!macroend
