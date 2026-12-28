#define AppVersion "1.3.3"

[Setup]
AppId=YouSound
AppName=YouSound
AppVersion={#AppVersion}
AppPublisher=YouSound
DefaultDirName={localappdata}\Programs\YouSound
DefaultGroupName=YouSound
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
MinVersion=10.0.17763
OutputDir=dist
OutputBaseFilename=YouSound-Setup
SetupIconFile=build\YouSound.ico
UninstallDisplayIcon={app}\unins000.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "german"; MessagesFile: "compiler:Languages\German.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Types]
Name: "desktop"; Description: "{cm:DesktopOnly}"
Name: "local"; Description: "{cm:LocalOnly}"
Name: "both"; Description: "{cm:BothModes}"

[Components]
Name: "desktop"; Description: "{cm:DesktopOnly}"; Types: desktop both
Name: "local"; Description: "{cm:LocalOnly}"; Types: local both

[Tasks]
Name: "localstartup"; Description: "{cm:LocalStartup}"; Components: local; Flags: unchecked

[Files]
Source: "dist\YouSound.exe"; DestDir: "{app}"; Components: desktop; Flags: ignoreversion
Source: "dist\YouSoundLocal.exe"; DestDir: "{app}"; Components: local; Flags: ignoreversion

[Icons]
Name: "{group}\YouSound"; Filename: "{app}\YouSound.exe"; WorkingDir: "{app}"; Components: desktop
Name: "{group}\YouSound Local"; Filename: "{app}\YouSoundLocal.exe"; WorkingDir: "{app}"; Components: local
Name: "{group}\{cm:OpenBrowser}"; Filename: "http://127.0.0.1:8765/"; IconFilename: "{app}\YouSoundLocal.exe"; Components: local

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "YouSoundLocal"; ValueData: """{app}\YouSoundLocal.exe"""; Components: local; Tasks: localstartup; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "YouSoundLocal"; Components: not local; Flags: deletevalue

[InstallDelete]
Type: files; Name: "{app}\YouSound.exe"; Components: not desktop
Type: files; Name: "{group}\YouSound.lnk"; Components: not desktop
Type: files; Name: "{app}\YouSoundLocal.exe"; Components: not local
Type: files; Name: "{group}\YouSound Local.lnk"; Components: not local
Type: files; Name: "{group}\{cm:OpenBrowser}.url"; Components: not local

[Run]
Filename: "{app}\YouSound.exe"; Description: "{cm:LaunchProgram,YouSound}"; Components: desktop; Flags: postinstall nowait skipifsilent
Filename: "{app}\YouSoundLocal.exe"; Description: "{cm:LaunchProgram,YouSound Local}"; Components: local and not desktop; Flags: postinstall nowait skipifsilent

[UninstallDelete]
Type: files; Name: "{group}\{cm:OpenBrowser}.url"

[Code]
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  RunCommand: String;
begin
  if (CurUninstallStep = usUninstall) and
     RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'YouSoundLocal', RunCommand) and
     (Pos(Lowercase(ExpandConstant('{app}\YouSoundLocal.exe')), Lowercase(RunCommand)) > 0) then
    RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'YouSoundLocal');
end;

[CustomMessages]
german.DesktopOnly=Nur Desktop-App
german.LocalOnly=Nur Browser-Dienst (YouSound Local)
german.BothModes=Desktop-App und Browser-Dienst
german.LocalStartup=YouSound Local bei der Windows-Anmeldung starten
german.OpenBrowser=YouSound im Browser öffnen
english.DesktopOnly=Desktop app only
english.LocalOnly=Browser service only (YouSound Local)
english.BothModes=Desktop app and browser service
english.LocalStartup=Start YouSound Local when signing in to Windows
english.OpenBrowser=Open YouSound in browser
