; The Windows service runs from C:\Program Files\Cor3HwLogger (a copy made by the service's
; own "install" verb), so replacing the app files never locks it. App upgrades therefore
; leave the service untouched; it is only updated from the app's Service tab when the
; bundled service version is newer than the installed one.

!macro NSIS_HOOK_PREINSTALL
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "App installed. Manage or update the background service from the Service tab."
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "Preserving C:\ProgramData\Cor3HwLogger historical telemetry database."
!macroend
