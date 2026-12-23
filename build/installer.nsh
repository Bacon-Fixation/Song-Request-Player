!include "nsDialogs.nsh"

!macro customWelcomePage
  Var SongRequestCreditFont
  Page custom SongRequestWelcome

  Function SongRequestWelcome
    !insertmacro MUI_HEADER_TEXT "Welcome to Song Request Player" "Song requests for your livestream"
    nsDialogs::Create 1018
    Pop $0
    StrCmp $0 error 0 +2
      Abort

    ${NSD_CreateLabel} 0 8u 100% 36u "Collect song requests from Twitch, Discord, and YouTube Live, manage your queue, and show what's playing on stream with OBS overlays."
    Pop $0


    ${NSD_CreateLabel} 0 48u 170u 10u "Much Love,"
    Pop $0
    CreateFont $SongRequestCreditFont "$(^Font)" "$(^FontSize)" "700"
    SendMessage $0 ${WM_SETFONT} $SongRequestCreditFont 1

    ${NSD_CreateLabel} 0 60u 170u 14u "-Bacon"
    Pop $0

    SendMessage $0 ${WM_SETFONT} $SongRequestCreditFont 1

    ${NSD_CreateButton} 0 83u 112u 17u "Support on Ko-fi"
    Pop $0
    ${NSD_OnClick} $0 SongRequestOpenKofi

    ${NSD_CreateButton} 118u 83u 112u 17u "GitHub Profile"
    Pop $0
    ${NSD_OnClick} $0 SongRequestOpenGitHub

    nsDialogs::Show
    System::Call 'gdi32::DeleteObject(p $SongRequestCreditFont)'
  FunctionEnd

  Function SongRequestOpenKofi
    Pop $0
    ExecShell "open" "https://ko-fi.com/baconfixation"
  FunctionEnd
  Function SongRequestOpenGitHub
    Pop $0
    ExecShell "open" "https://github.com/Bacon-Fixation"
  FunctionEnd
!macroend
