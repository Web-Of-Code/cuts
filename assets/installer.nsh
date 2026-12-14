; Explorer right-click entry "Open with Cuts" for common video types. Uses
; SystemFileAssociations, so the user's default app for each type is not
; changed. SHCTX is HKCU for a per-user install and HKLM for all users.
!macro cutsVerb EXT
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\Cuts" "" "Open with Cuts"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\Cuts" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\Cuts\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro cutsVerbRemove EXT
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\Cuts"
!macroend

!macro customInstall
  !insertmacro cutsVerb ".mp4"
  !insertmacro cutsVerb ".mov"
  !insertmacro cutsVerb ".m4v"
  !insertmacro cutsVerb ".mkv"
  !insertmacro cutsVerb ".ts"
  !insertmacro cutsVerb ".mts"
  !insertmacro cutsVerb ".m2ts"
  ; Tell Explorer the menus changed.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  !insertmacro cutsVerbRemove ".mp4"
  !insertmacro cutsVerbRemove ".mov"
  !insertmacro cutsVerbRemove ".m4v"
  !insertmacro cutsVerbRemove ".mkv"
  !insertmacro cutsVerbRemove ".ts"
  !insertmacro cutsVerbRemove ".mts"
  !insertmacro cutsVerbRemove ".m2ts"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
