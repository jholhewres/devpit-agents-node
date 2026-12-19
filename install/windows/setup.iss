; The Windows installer of the node: for one account, with no administrator.
; iscc /DVersion=1.2.3 /DBinary=C:\path\devpit-node.exe /O<folder> setup.iss
#ifndef Version
  #error Version is needed
#endif
#ifndef Binary
  #error Binary is needed
#endif

[Setup]
AppId={{6F0B0C1B-6E0C-4B7C-9C0E-3B1D5E2B7A41}
AppName=devpit Agents
AppVersion={#Version}
AppPublisher=devpit
AppPublisherURL=https://agents.devpit.app
DefaultDirName={localappdata}\Programs\devpit-agents
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableWelcomePage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
; What runs is ended by the node itself, which keeps the open sessions.
CloseApplications=no
ChangesEnvironment=yes
OutputBaseFilename=devpit-agents-setup
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=devpit Agents

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "ptbr"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[CustomMessages]
en.Needs=What is missing on this computer:
ptbr.Needs=O que falta neste computador:
en.Git=Install Git for Windows, which agents run commands with
ptbr.Git=Instalar o Git for Windows, com que os agentes rodam comandos
en.Claude=Install Claude Code, from its makers
ptbr.Claude=Instalar o Claude Code, direto do fabricante
en.ClaudeLauncher=Install Claude Code with its official installer: the one here only launches it, and agents need the program itself
ptbr.ClaudeLauncher=Instalar o Claude Code pelo instalador oficial: o que há aqui só o inicia, e os agentes precisam do programa em si
en.GettingGit=Installing Git for Windows...
ptbr.GettingGit=Instalando o Git for Windows...
en.GettingClaude=Installing Claude Code...
ptbr.GettingClaude=Instalando o Claude Code...
en.Starting=Starting devpit Agents...
ptbr.Starting=Iniciando o devpit Agents...
en.NotStarted=devpit Agents was installed but did not start.%n%nReason: %1%n%nFix that and run this installer once more.
ptbr.NotStarted=O devpit Agents foi instalado, mas não iniciou.%n%nMotivo: %1%n%nResolva isso e rode este instalador de novo.
en.Admin=This installer was opened as administrator, so agents would work with an administrator's powers until you log on again.%n%nBetter: close it and open it with a double click. Go on anyway?
ptbr.Admin=Este instalador foi aberto como administrador, então os agentes teriam poderes de administrador até você entrar no Windows de novo.%n%nMelhor: feche e abra com dois cliques. Continuar mesmo assim?
en.GitByHand=Git for Windows was not installed. Its page opens now: install it and keep what it suggests. Agents cannot open sessions until then.
ptbr.GitByHand=O Git for Windows não foi instalado. A página dele abre agora: instale e aceite o que ele sugerir. Até lá, os agentes não abrem sessões.
en.ClaudeByHand=Claude Code was not installed. Its page opens now and shows how. Agents cannot work until then.
ptbr.ClaudeByHand=O Claude Code não foi instalado. A página dele abre agora e mostra como. Até lá, os agentes não trabalham.
en.Login=Log in to Claude Code (its own window asks you)
ptbr.Login=Entrar no Claude Code (a janela dele pede o seu login)
en.Connect=Connect this computer in the browser
ptbr.Connect=Conectar este computador pelo navegador
en.DeleteData=Delete this computer's connection and settings too?%n%nYes: the connection, settings and logs are deleted.%nNo: they stay, and installing again finds them.
ptbr.DeleteData=Apagar também a conexão e os ajustes deste computador?%n%nSim: a conexão, os ajustes e os registros são apagados.%nNão: ficam guardados, e uma nova instalação os encontra.

[Tasks]
Name: "git"; Description: "{cm:Git}"; GroupDescription: "{cm:Needs}"; Check: not HasGit
Name: "claude"; Description: "{code:ClaudeTask}"; GroupDescription: "{cm:Needs}"; Check: not HasClaude

[Files]
Source: "{#Binary}"; DestDir: "{app}\versions\{#Version}"; DestName: "devpit-node.exe"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\devpit Agents"; Filename: "{sys}\conhost.exe"; Parameters: "--headless ""{app}\current\devpit-node.exe"" screen --open"; IconFilename: "{app}\current\devpit-node.exe"

Name: "{app}\Claude Code login"; Filename: "{app}\current\devpit-node.exe"; Parameters: "login"

[Run]
Filename: "{app}\current\devpit-node.exe"; Parameters: "login"; Description: "{cm:Login}"; Flags: postinstall skipifsilent; Check: NeedsLogin
Filename: "{app}\current\devpit-node.exe"; Parameters: "pair --open"; Description: "{cm:Connect}"; Flags: postinstall nowait runhidden skipifsilent; Check: HasStarted

[Code]
var
  Started, LoginAsked, LoginNeeded: Boolean;
  Moved: String;

function InitializeSetup: Boolean;
begin
  Result := not IsAdmin
    or (SuppressibleMsgBox(CustomMessage('Admin'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDYES) = IDYES);
end;

{ The account's own PATH, so that the commands the node tells of are found in a terminal. }
procedure SetPath(Wanted: Boolean);
var
  Path, Own: String;
begin
  Own := ExpandConstant('{app}\current');
  if not RegQueryStringValue(HKCU, 'Environment', 'Path', Path) then
    Path := '';
  if Wanted = (Pos(';' + Lowercase(Own) + ';', ';' + Lowercase(Path) + ';') > 0) then
    Exit;
  if Wanted then
  begin
    if (Path <> '') and (Path[Length(Path)] <> ';') then
      Path := Path + ';';
    Path := Path + Own;
  end
  else
  begin
    Path := ';' + Path + ';';
    StringChangeEx(Path, ';' + Own + ';', ';', True);
    Path := Copy(Path, 2, Length(Path) - 2);
  end;
  RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Path);
end;

function GitIn(Dir: String): Boolean;
begin
  Result := (Dir <> '') and FileExists(Dir + '\bin\bash.exe') and FileExists(Dir + '\cmd\git.exe');
end;

function HasGit: Boolean;
begin
  Result := GitIn(ExpandConstant('{commonpf64}\Git')) or GitIn(ExpandConstant('{localappdata}\Programs\Git'))
    or GitIn(ExpandConstant('{%USERPROFILE}\scoop\apps\git\current'));
end;

{ On PATH, in a place of this account or of the system: elsewhere another account may have put it. }
function OnPath(Name: String): String;
begin
  Result := Lowercase(FileSearch(Name, GetEnv('PATH')));
  if (Pos(Lowercase(ExpandConstant('{%USERPROFILE}\')), Result) <> 1) and (Pos(Lowercase(ExpandConstant('{commonpf64}\')), Result) <> 1) then
    Result := '';
end;

{ Not a launcher, nor the text npm leaves in place of a program it could not bring. }
function IsProgram(Path: String): Boolean;
var
  Size: Integer;
begin
  Result := (Path <> '') and FileSize(Path, Size) and (Size > 1024 * 1024);
end;

{ npm's `claude.cmd` runs this program of its package, where there is one. }
function InNpm(Script: String): Boolean;
begin
  Result := (Script <> '') and IsProgram(ExtractFilePath(Script) + 'node_modules\@anthropic-ai\claude-code\bin\claude.exe');
end;

{ As `windowsClaude` looks: its own installer, winget and npm. }
function HasClaude: Boolean;
var
  Found: TFindRec;
begin
  Result := FileExists(ExpandConstant('{%USERPROFILE}\.local\bin\claude.exe'))
    or FileExists(ExpandConstant('{localappdata}\Microsoft\WinGet\Links\claude.exe'))
    or InNpm(ExpandConstant('{userappdata}\npm\claude.cmd'))
    or IsProgram(OnPath('claude.exe')) or InNpm(OnPath('claude.exe')) or InNpm(OnPath('claude.cmd'));
  if not Result and FindFirst(ExpandConstant('{localappdata}\Microsoft\WinGet\Packages\Anthropic.ClaudeCode_*'), Found) then
  begin
    Result := True;
    FindClose(Found);
  end;
end;

{ What the box to install it says, also where something only launches it. }
function ClaudeTask(Param: String): String;
begin
  if FileExists(ExpandConstant('{userappdata}\npm\claude.cmd')) or (OnPath('claude.cmd') <> '') or (OnPath('claude.exe') <> '') then
    Result := CustomMessage('ClaudeLauncher')
  else
    Result := CustomMessage('Claude');
end;

function Node(Args: String): Integer;
begin
  if not Exec(ExpandConstant('{app}\current\devpit-node.exe'), Args, '', SW_HIDE, ewWaitUntilTerminated, Result) then
    Result := -1;
end;

{ What the last page offers works only with the node in its place and started. }
function HasStarted: Boolean;
begin
  Result := Started;
end;

function NeedsLogin: Boolean;
begin
  if Started and not LoginAsked then
  begin
    LoginAsked := True;
    LoginNeeded := HasClaude and (Node('login --check') <> 0);
  end;
  Result := LoginNeeded;
end;

{ Windows lets a program that runs be renamed, not replaced: an open session keeps the old one. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Binary: String;
begin
  Binary := ExpandConstant('{app}\versions\{#Version}\devpit-node.exe');
  if FileExists(Binary) then
  begin
    Moved := Binary + '.' + GetDateTimeString('yyyymmddhhnnss', #0, #0) + '.old';
    if not RenameFile(Binary, Moved) then
      Moved := '';
  end;
  Result := '';
end;

{ Cancelled or failed, the one that was there goes back. }
procedure DeinitializeSetup;
var
  Binary: String;
begin
  if Moved = '' then
    Exit;
  Binary := ExpandConstant('{app}\versions\{#Version}\devpit-node.exe');
  if not FileExists(Binary) then
    RenameFile(Moved, Binary)
  else
    DeleteFile(Moved);
end;

procedure Open(Address: String);
var
  Code: Integer;
begin
  ShellExec('open', Address, '', '', SW_SHOWNORMAL, ewNoWait, Code);
end;

{ Starts the node; what it says when it cannot is left in a file, as it has no window. }
procedure StartNode;
var
  Code, I, Left: Integer;
  Binary, Report, Why: String;
  Lines: TArrayOfString;
  Ran: Boolean;
begin
  Report := ExpandConstant('{tmp}\why.txt');
  Binary := ExpandConstant('{app}\versions\{#Version}\devpit-node.exe');
  { An antivirus may hold what was just put there: tried again while it does not run, or cannot be put in use. }
  for Left := 5 downto 0 do
  begin
    Ran := Exec(Binary, 'service install --report "' + Report + '"', '', SW_HIDE, ewWaitUntilTerminated, Code);
    if (Ran and FileExists(ExpandConstant('{app}\current\devpit-node.exe'))) or (Left = 0) then
      Break;
    Log('The node was not put in use: ' + IntToStr(Code));
    Sleep(2000);
  end;
  if not Ran then
    Why := SysErrorMessage(Code)
  else if Code = 0 then
    Started := True
  else if LoadStringsFromFile(Report, Lines) then
    for I := 0 to GetArrayLength(Lines) - 1 do
      Why := Why + Lines[I] + #13#10;
  if Started then
    Exit;
  Why := Trim(Why);
  if Why = '' then
    Why := 'devpit-node.exe: ' + IntToStr(Code);
  Log('The node did not start: ' + Why);
  SuppressibleMsgBox(FmtMessage(CustomMessage('NotStarted'), [Why]), mbError, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
begin
  if CurStep <> ssPostInstall then
    Exit;
  if WizardIsTaskSelected('git') then
  begin
    WizardForm.StatusLabel.Caption := CustomMessage('GettingGit');
    { By its full path, the account's own: another account may have put one on PATH. Without it, the person is taken to the page. }
    Exec(ExpandConstant('{localappdata}\Microsoft\WindowsApps\winget.exe'), 'install --id Git.Git --exact --source winget --scope user --silent --accept-package-agreements --accept-source-agreements', '', SW_HIDE, ewWaitUntilTerminated, Code);
  end;
  if WizardIsTaskSelected('claude') then
  begin
    WizardForm.StatusLabel.Caption := CustomMessage('GettingClaude');
    Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), '-NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"', '', SW_HIDE, ewWaitUntilTerminated, Code);
  end;
  SetPath(True);
  WizardForm.StatusLabel.Caption := CustomMessage('Starting');
  StartNode;
  if not HasGit then
  begin
    SuppressibleMsgBox(CustomMessage('GitByHand'), mbInformation, MB_OK, IDOK);
    if not WizardSilent then Open('https://git-scm.com/downloads/win');
  end;
  if not HasClaude then
  begin
    SuppressibleMsgBox(CustomMessage('ClaudeByHand'), mbInformation, MB_OK, IDOK);
    if not WizardSilent then Open('https://code.claude.com/docs/en/setup');
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
  begin
    { Asked first: to undo the connection the node has to be there still. }
    if SuppressibleMsgBox(CustomMessage('DeleteData'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) = IDYES then
    begin
      Node('unpair');
      Node('service uninstall --sessions');
      DelTree(ExpandConstant('{%USERPROFILE}\.devpit-node'), True, True, True);
    end
    else
      Node('service uninstall --sessions');
    if DirExists(ExpandConstant('{%USERPROFILE}\.devpit-node-dev')) then
      Node('--env dev service uninstall --sessions');
    SetPath(False);
    { The link alone, never what it leads to. }
    RemoveDir(ExpandConstant('{app}\current'));
  end;
  if CurUninstallStep = usPostUninstall then
  begin
    DelTree(ExpandConstant('{app}\versions'), True, True, True);
    DelTree(ExpandConstant('{app}'), True, True, True);
  end;
end;
