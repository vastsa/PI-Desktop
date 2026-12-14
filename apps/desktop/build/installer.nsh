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
!endif
