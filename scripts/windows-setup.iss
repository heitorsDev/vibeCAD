; The Windows installer, built by scripts/package.sh with Inno Setup 6. For this user only, so it
; needs no administrator. vibeCAD also runs it, without a window, to update itself.
#ifndef AppVersion
  #error Pass /DAppVersion
#endif
#define Numbers Pos("-", AppVersion) ? Copy(AppVersion, 1, Pos("-", AppVersion) - 1) : AppVersion

[Setup]
AppId={{3B0E6F0C-6B0B-4B53-9C55-7E0F4C3D5A21}
AppName=vibeCAD
AppVersion={#AppVersion}
AppVerName=vibeCAD {#AppVersion}
AppPublisher=heitorsDev
AppPublisherURL=https://github.com/heitorsDev/vibeCAD
VersionInfoVersion={#Numbers}
SourceDir=..
OutputDir=dist
OutputBaseFilename=vibecad-setup-x86_64
SetupIconFile=assets\icon.ico
UninstallDisplayIcon={app}\icon.ico
WizardStyle=modern
PrivilegesRequired=lowest
; The updater looks here, so the folder cannot be chosen.
DefaultDirName={localappdata}\Programs\vibeCAD
DisableDirPage=yes
UsePreviousAppDir=no
DisableProgramGroupPage=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
ChangesEnvironment=yes
; Running programs are moved aside instead, so an agent keeps its tools.
CloseApplications=no
Compression=lzma2
SolidCompression=yes

[Tasks]
Name: "claude"; Description: "Add the vibeCAD plugin to Claude Code, if it is installed"
Name: "desktop"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "target\release\vibecad.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "assets\icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: ".claude-plugin\*"; DestDir: "{app}\claude\.claude-plugin"; Flags: ignoreversion recursesubdirs
Source: "plugin\*"; DestDir: "{app}\claude\plugin"; Flags: ignoreversion recursesubdirs

[InstallDelete]
Type: filesandordirs; Name: "{app}\claude"

[UninstallDelete]
Type: files; Name: "{app}\vibecad-old-*.exe"

[Icons]
Name: "{autoprograms}\vibeCAD"; Filename: "{app}\vibecad.exe"; Parameters: "start"; IconFilename: "{app}\icon.ico"; Comment: "Onshape with live context for coding agents"
Name: "{autodesktop}\vibeCAD"; Filename: "{app}\vibecad.exe"; Parameters: "start"; IconFilename: "{app}\icon.ico"; Tasks: desktop

[Registry]
; Agents and the plugin's hook find vibecad through PATH.
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{code:PathWithApp}"; Check: NotOnPath

[Run]
Filename: "{cmd}"; Parameters: "/d /c claude plugin marketplace add ""{app}\claude"" & claude plugin marketplace update vibecad & claude plugin install vibecad@vibecad --scope user & claude plugin update vibecad@vibecad --scope user"; Flags: runhidden; Tasks: claude; StatusMsg: "Adding the plugin to Claude Code..."
Filename: "{app}\vibecad.exe"; Parameters: "start"; Description: "Open vibeCAD"; Flags: nowait postinstall skipifsilent

[Code]
var
  Aside: String;

function UserPath: String;
begin
  if not RegQueryStringValue(HKCU, 'Environment', 'Path', Result) then Result := '';
end;

function NotOnPath: Boolean;
begin
  Result := Pos(';' + Lowercase(ExpandConstant('{app}')) + ';', ';' + Lowercase(UserPath) + ';') = 0;
end;

function PathWithApp(Param: String): String;
begin
  Result := UserPath;
  if (Result <> '') and (Result[Length(Result)] <> ';') then Result := Result + ';';
  Result := Result + ExpandConstant('{app}');
end;

{ Windows cannot overwrite a running program, but it can rename it. }
procedure MoveAside;
var
  Found: TFindRec;
  Dir: String;
begin
  Dir := ExpandConstant('{app}\');
  if FindFirst(Dir + 'vibecad-old-*.exe', Found) then
  try
    repeat DeleteFile(Dir + Found.Name); until not FindNext(Found);
  finally
    FindClose(Found);
  end;
  if FileExists(Dir + 'vibecad.exe') then
  begin
    Aside := Dir + 'vibecad-old-' + GetDateTimeString('yyyymmddhhnnss', #0, #0) + '.exe';
    if not RenameFile(Dir + 'vibecad.exe', Aside) then Aside := '';
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then MoveAside;
end;

{ Puts the old program back if the new one did not arrive. }
procedure DeinitializeSetup;
begin
  if (Aside <> '') and not FileExists(ExpandConstant('{app}\vibecad.exe')) then
    RenameFile(Aside, ExpandConstant('{app}\vibecad.exe'));
end;

function InitializeUninstall: Boolean;
var
  Code: Integer;
begin
  Result := True;
  if Exec(ExpandConstant('{app}\vibecad.exe'), 'stop', '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0) then Sleep(3000);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Path, App: String;
  At: Integer;
begin
  if CurUninstallStep <> usPostUninstall then exit;
  App := ExpandConstant('{app}');
  Path := ';' + UserPath + ';';
  At := Pos(';' + Lowercase(App) + ';', Lowercase(Path));
  if At = 0 then exit;
  Delete(Path, At, Length(App) + 1);
  Path := Copy(Path, 2, Length(Path) - 2);
  if Path = '' then RegDeleteValue(HKCU, 'Environment', 'Path')
  else RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Path);
end;
