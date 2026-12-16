!ifndef BUILD_UNINSTALLER
  !macro customInstallMode
    ; Let the assisted installer apply the selected scope and handle elevation.
    ${If} ${isUpdated}
    ${AndIf} $hasPerMachineInstallation != $hasPerUserInstallation
    ${AndIfNot} ${isForAllUsers}
    ${AndIfNot} ${isForCurrentUser}
      StrCpy $isForceMachineInstall $hasPerMachineInstallation
      StrCpy $isForceCurrentInstall $hasPerUserInstallation
    ${EndIf}
  !macroend

  !macro customInstall
    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      ; A retained shortcut may still target an obsolete installation.
      ${If} $keepShortcuts == "true"
      ${AndIf} ${FileExists} "$newStartMenuLink"
        CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
        WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
      ${EndIf}
    !endif
  !macroend
!else
  !macro customUnInstall
    ; Keep login settings across updates and leave other installations alone.
    ${IfNot} ${isUpdated}
      Push $0
      ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
      ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
      ${OrIf} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --pi-login-tray'
        DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
      ${EndIf}
      Pop $0
    ${EndIf}
  !macroend
!endif
