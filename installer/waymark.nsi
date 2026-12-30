; The Windows installer (#247). Built by scripts/build_installer.mjs, which passes VERSION, PAYLOAD, ICON, TEXTS and OUT.
; One double-click, no question, no administrator. Two rules make it safe to stop at any moment:
; - every version gets a folder of its own, filled under another name first; the icons move to it only when it is whole;
; - settings and data lie outside, in %LOCALAPPDATA%\Waymark, and are never written here.
;
; Options: /S no window   /D=<folder> where the program goes (last, without quotes)   /DATA=<folder> where the data is
;          /NAME=<name> another installation beside "Waymark", with its own folders, icons and entry in "Installed apps"
;          /NORUN do not open Waymark afterwards   /DOWNGRADE install although a newer version is there   /LCID=<number>
; The uninstaller takes /S, and /DELETEDATA to remove sign-ins, settings and records as well.
; Exit codes: 0 done, 2 files could not be written, 3 the new folder could not be put in place, 4 still in use, 5 a newer version is installed, 6 not a 64-bit Windows.
Unicode true
ManifestDPIAware true
ManifestSupportedOS all
!include MUI2.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include x64.nsh
!include Sections.nsh

Name "Waymark"
OutFile "${OUT}"
InstallDir ""
RequestExecutionLevel user
!ifdef QUICK
  SetCompressor zlib
!else
  SetCompressor /SOLID lzma
!endif
CRCCheck force
AllowSkipFiles off
AutoCloseWindow true
ShowInstDetails nevershow
ShowUninstDetails nevershow
SpaceTexts none
BrandingText "Waymark ${VERSION}"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_COMPONENTSPAGE_NODESC
!define MUI_COMPONENTSPAGE_TEXT_TOP "$(T_REMOVE)"
!define MUI_COMPONENTSPAGE_TEXT_COMPLIST " "
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_COMPONENTS
!insertmacro MUI_UNPAGE_INSTFILES
; The first one is used for every language that is not here.
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "TradChinese"
!insertmacro MUI_LANGUAGE "Japanese"
!insertmacro MUI_LANGUAGE "Korean"
!insertmacro MUI_LANGUAGE "German"
!insertmacro MUI_LANGUAGE "French"
!insertmacro MUI_LANGUAGE "Spanish"
!insertmacro MUI_LANGUAGE "PortugueseBR"
!include "${TEXTS}"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "Waymark"
VIAddVersionKey /LANG=1033 "FileDescription" "Waymark Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "Waymark contributors"

!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define COPIES "Software\Waymark\Installations"
!define EXE "node_modules\electron\dist\electron.exe"
Var Called ; "Waymark", or what /NAME says
Var Data
Var App ; the folder of this version

!macro OwnLanguage
  ; Windows in Hong Kong and Macau: the nearest table would be the one with simplified characters.
  System::Call 'kernel32::GetUserDefaultUILanguage() i .r0'
  ${If} $0 = 3076
  ${OrIf} $0 = 5124
    StrCpy $LANGUAGE 1028
  ${EndIf}
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/LCID=" $0
  ${IfNot} ${Errors}
    StrCpy $LANGUAGE $0
  ${EndIf}
!macroend

Function .onInit
  !insertmacro OwnLanguage
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "$(T_X64)" /SD IDOK
    SetErrorLevel 6
    Abort
  ${EndIf}
  StrCpy $Called "Waymark"
  ClearErrors
  ${GetOptions} $1 "/NAME=" $0
  ${IfNot} ${Errors}
    StrCpy $Called $0
  ${EndIf}
  ; A second double-click while the first is unpacking.
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "WaymarkSetup.$Called") p .r2 ?e'
  Pop $0
  ${If} $0 <> 0
    Quit
  ${EndIf}
  ; An installation that is there keeps its folders.
  ${If} $INSTDIR == ""
    ReadRegStr $INSTDIR HKCU "${UNINSTALL}\$Called" "InstallLocation"
  ${EndIf}
  ${If} $INSTDIR == ""
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\$Called"
  ${EndIf}
  ClearErrors
  ${GetOptions} $1 "/DATA=" $Data
  ${If} ${Errors}
    ReadRegStr $Data HKCU "${UNINSTALL}\$Called" "DataFolder"
  ${EndIf}
  ${If} $Data == ""
    StrCpy $Data "$LOCALAPPDATA\$Called"
  ${EndIf}
  ReadRegStr $2 HKCU "${UNINSTALL}\$Called" "DisplayVersion"
  ClearErrors
  ${GetOptions} $1 "/DOWNGRADE" $0
  ${If} $2 != ""
  ${AndIf} ${Errors}
    ${VersionCompare} "$2" "${VERSION}" $0
    ${If} $0 = 1
      MessageBox MB_ICONINFORMATION|MB_OK "$(T_NEWER) $2" /SD IDOK
      SetErrorLevel 5
      Abort
    ${EndIf}
  ${EndIf}
FunctionEnd

; A version that anything runs from cannot be renamed. Renaming first and deleting then means that it stays whole.
!macro EachFolder PATTERN
  FindFirst $2 $3 "$INSTDIR\${PATTERN}"
  ${DoWhile} $3 != ""
!macroend
!macro NextFolder
    FindNext $2 $3
  ${Loop}
  FindClose $2
!macroend
!macro SetAsideVersions KEEP
  StrCpy $6 0 ; how many are held
  !insertmacro EachFolder "app-*"
    ${If} "$INSTDIR\$3" != "${KEEP}"
      ClearErrors
      Rename "$INSTDIR\$3" "$INSTDIR\old-$3"
      ${If} ${Errors}
        IntOp $6 $6 + 1
      ${EndIf}
    ${EndIf}
  !insertmacro NextFolder
!macroend
!macro DeleteSetAside
  !insertmacro EachFolder "old-*"
    RMDir /r "$INSTDIR\$3"
  !insertmacro NextFolder
!macroend

Section
  SetDetailsPrint textonly
  DetailPrint "$(T_WORKING)"
  SetDetailsPrint none
  RMDir /r "$INSTDIR\new"
  SetOutPath "$INSTDIR\new"
  ClearErrors
  File /r "${PAYLOAD}\*.*"
  ${If} ${Errors}
    SetOutPath "$INSTDIR"
    RMDir /r "$INSTDIR\new"
    MessageBox MB_ICONSTOP|MB_OK "$(T_NOTWRITTEN)" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  SetOutPath "$INSTDIR"
  File "/oname=waymark.ico" "${ICON}"
  StrCpy $App "$INSTDIR\app-${VERSION}"
  ${If} ${FileExists} "$App\*.*"
    System::Call 'kernel32::GetTickCount() i .r0'
    StrCpy $App "$App-$0"
  ${EndIf}
  ; A virus scanner may hold a file of the new folder for a moment.
  StrCpy $4 0
  ${Do}
    ClearErrors
    Rename "$INSTDIR\new" "$App"
    ${IfNot} ${Errors}
      ${Break}
    ${EndIf}
    IntOp $4 $4 + 1
    Sleep 500
  ${LoopUntil} $4 > 40
  ${IfNot} ${FileExists} "$App\package.json"
    MessageBox MB_ICONSTOP|MB_OK "$(T_NOTPLACED)" /SD IDOK
    SetErrorLevel 3
    Abort
  ${EndIf}
  ; Site packs beside the version that is replaced go along (#491), unless this installer brings its own (build_installer.mjs --packs).
  ReadRegStr $5 HKCU "${UNINSTALL}\$Called" "AppDir"
  ${If} $5 != ""
  ${AndIf} ${FileExists} "$5\site-packs\*.json"
  ${AndIfNot} ${FileExists} "$App\site-packs\*.*"
    CreateDirectory "$App\site-packs"
    CopyFiles /SILENT "$5\site-packs\*.json" "$App\site-packs"
  ${EndIf}
  !define START '"$App\dist\app\electron-main.js" --waymark-inprocess "--waymark-data=$Data"'
  ; The virus scanner sees the new files now and not at the first start (src/app/openFiles.ts). An earlier version still runs.
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
  System::Call 'kernel32::SetEnvironmentVariable(t "UV_THREADPOOL_SIZE", t "32")'
  nsExec::Exec '"$App\${EXE}" "$App\dist\app\openFiles.js"'
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "UV_THREADPOOL_SIZE", p 0)'
  ; No pointer changes, and no silent interruption, until the running version agrees.
  StrCpy $7 ""
  StrCpy $8 ""
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/NORUN" $0
  ${IfNot} ${Errors}
    StrCpy $7 "--no-run"
  ${EndIf}
checkWork:
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
  nsExec::ExecToStack '"$App\${EXE}" "$App\dist\app\installerRestart.js" "$Data" $7 $8'
  Pop $0
  Pop $1
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)'
  StrCmp $0 "0" restartDone
  StrCmp $0 "10" askLegacy
  StrCmp $0 "11" askBusy
  MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "$(T_INUSE)" /SD IDCANCEL IDRETRY checkAgain
  Goto stopUpdate
askBusy:
  MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE "$1 - $(T_BUSY)" /SD IDABORT IDRETRY checkAgain IDIGNORE interrupt
  Goto stopUpdate
interrupt:
  StrCpy $8 "--force"
  Goto checkWork
checkAgain:
  StrCpy $8 ""
  Goto checkWork
askLegacy:
  MessageBox MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON2 "$(T_LEGACY)" /SD IDNO IDNO stopUpdate
  nsExec::Exec '"$App\${EXE}" ${START} --waymark-quit'
  Pop $0
  StrCmp $0 "0" restartDone
stopUpdate:
  ; Nothing points to the new folder and nothing runs from it. Left there, each try while Waymark was busy added a whole copy.
  RMDir /r "$App"
  SetErrorLevel 4
  Abort
restartDone:
  ReadRegStr $5 HKCU "${UNINSTALL}\$Called" "AppDir"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "AppDir" "$App"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "DataFolder" "$Data"
  WriteRegStr HKCU "${COPIES}" "$Called" "$Data"
  WriteINIStr "$INSTDIR\install.ini" "Waymark" "Name" "$Called"
  ; The icons start in the folder of the executable: Electron replaces one in the start menu that does not (src/app/windowsShortcuts.ts).
  SetOutPath "$App\node_modules\electron\dist"
  ; An icon somebody has removed stays away.
  ${If} $5 == ""
  ${OrIf} ${FileExists} "$DESKTOP\$Called.lnk"
    CreateShortCut "$DESKTOP\$Called.lnk" "$App\${EXE}" '${START}' "$INSTDIR\waymark.ico"
  ${EndIf}
  CreateShortCut "$SMPROGRAMS\$Called.lnk" "$App\${EXE}" '${START}' "$INSTDIR\waymark.ico"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "DisplayName" "$Called"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "DisplayIcon" "$INSTDIR\waymark.ico"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "Publisher" "Waymark"
  WriteRegStr HKCU "${UNINSTALL}\$Called" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL}\$Called" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL}\$Called" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL}\$Called" "NoRepair" 1
  SectionGetSize 0 $0
  WriteRegDWORD HKCU "${UNINSTALL}\$Called" "EstimatedSize" $0
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/NORUN" $0
  ${If} ${Errors}
    Exec '"$App\${EXE}" ${START}'
  ${EndIf}
  ; The process before may need a moment to end. What is still there after that, the new version removes later.
  StrCpy $4 0
  ${Do}
    !insertmacro SetAsideVersions "$App"
    IntOp $4 $4 + 1
    ${If} $6 == 0
    ${OrIf} $4 > 10
      ${Break}
    ${EndIf}
    Sleep 500
  ${Loop}
  !insertmacro DeleteSetAside
SectionEnd

Section "un.$(T_PROGRAM)" SecProgram
  SectionIn RO
  ${Do}
    ${If} ${FileExists} "$App\${EXE}"
      nsExec::Exec '"$App\${EXE}" "$App\dist\app\electron-main.js" --waymark-inprocess "--waymark-data=$Data" --waymark-quit'
      Pop $0
    ${EndIf}
    ; What was closed needs a moment to end.
    StrCpy $4 0
    ${Do}
      !insertmacro SetAsideVersions ""
      IntOp $4 $4 + 1
      ${If} $6 == 0
      ${OrIf} $4 > 30
        ${Break}
      ${EndIf}
      Sleep 500
    ${Loop}
    ${If} $6 == 0
      ${Break}
    ${EndIf}
    ; Nothing is removed while one of them is in use.
    !insertmacro EachFolder "old-app-*"
      StrCpy $7 $3 "" 4
      Rename "$INSTDIR\$3" "$INSTDIR\$7"
    !insertmacro NextFolder
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "$(T_INUSE)" /SD IDCANCEL IDRETRY +4
    SetErrorLevel 4
    Abort
    Nop
  ${Loop}
  !insertmacro DeleteSetAside
  RMDir /r "$INSTDIR\new"
  Delete "$INSTDIR\waymark.ico"
  Delete "$INSTDIR\install.ini"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$DESKTOP\$Called.lnk"
  Delete "$SMPROGRAMS\$Called.lnk"
  DeleteRegKey HKCU "${UNINSTALL}\$Called"
  DeleteRegValue HKCU "${COPIES}" "$Called"
  DeleteRegKey /ifempty HKCU "${COPIES}"
SectionEnd

; Not ticked: sign-ins, settings and records stay unless somebody asks for this.
Section /o "un.$(T_DATA)" SecData
  ${If} $Data != ""
  ${AndIf} ${FileExists} "$Data\config.json"
    ; The browser that was closed a moment ago lets go of its last files a little later.
    StrCpy $4 0
    ${Do}
      RMDir /r "$Data\data"
      IntOp $4 $4 + 1
      ${IfNot} ${FileExists} "$Data\data\*.*"
      ${OrIf} $4 > 30
        ${Break}
      ${EndIf}
      Sleep 500
    ${Loop}
    Delete "$Data\config.json"
    RMDir "$Data"
  ${EndIf}
SectionEnd

Function un.onInit
  !insertmacro OwnLanguage
  ReadINIStr $Called "$INSTDIR\install.ini" "Waymark" "Name"
  ${If} $Called == ""
    StrCpy $Called "Waymark"
  ${EndIf}
  ReadRegStr $Data HKCU "${UNINSTALL}\$Called" "DataFolder"
  ReadRegStr $App HKCU "${UNINSTALL}\$Called" "AppDir"
  ClearErrors
  ${GetOptions} $1 "/DELETEDATA" $0
  ${IfNot} ${Errors}
    !insertmacro SelectSection ${SecData}
  ${EndIf}
FunctionEnd
