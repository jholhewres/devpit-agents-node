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
en.GettingGit=Installing Git for Windows...
ptbr.GettingGit=Instalando o Git for Windows...
en.GettingClaude=Installing Claude Code...
ptbr.GettingClaude=Instalando o Claude Code...
en.Starting=Starting devpit Agents...
ptbr.Starting=Iniciando o devpit Agents...
en.NotStarted=devpit Agents was installed but did not start. Open it again from the Start menu, or run this installer once more.
ptbr.NotStarted=O devpit Agents foi instalado, mas não iniciou. Abra-o pelo menu Iniciar ou rode este instalador de novo.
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
Name: "claude"; Description: "{cm:Claude}"; GroupDescription: "{cm:Needs}"; Check: not HasClaude

[Files]
Source: "{#Binary}"; DestDir: "{app}\versions\{#Version}"; DestName: "devpit-node.exe"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\devpit Agents"; Filename: "{sys}\conhost.exe"; Parameters: "--headless ""{app}\current\devpit-node.exe"" screen --open"; IconFilename: "{app}\current\devpit-node.exe"

[Run]
Filename: "{app}\current\devpit-node.exe"; Parameters: "login"; Description: "{cm:Login}"; Flags: postinstall skipifsilent; Check: NeedsLogin
Filename: "{app}\current\devpit-node.exe"; Parameters: "pair --open"; Description: "{cm:Connect}"; Flags: postinstall nowait runhidden skipifsilent

[Code]
var
  LoginAsked, LoginNeeded: Boolean;

function GitIn(Dir: String): Boolean;
begin
  Result := (Dir <> '') and FileExists(Dir + '\bin\bash.exe') and FileExists(Dir + '\cmd\git.exe');
end;

function HasGit: Boolean;
begin
  Result := GitIn(ExpandConstant('{commonpf64}\Git')) or GitIn(ExpandConstant('{localappdata}\Programs\Git'))
    or GitIn(ExpandConstant('{%USERPROFILE}\scoop\apps\git\current'));
end;

{ As `windowsClaude` looks: its own installer, winget and npm. }
function HasClaude: Boolean;
var
  Found: TFindRec;
begin
  Result := FileExists(ExpandConstant('{%USERPROFILE}\.local\bin\claude.exe'))
    or FileExists(ExpandConstant('{localappdata}\Microsoft\WinGet\Links\claude.exe'))
    or FileExists(ExpandConstant('{userappdata}\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe'))
    or (FileSearch('claude.exe', GetEnv('PATH')) <> '') or (FileSearch('claude.cmd', GetEnv('PATH')) <> '');
  if not Result and FindFirst(ExpandConstant('{localappdata}\Microsoft\WinGet\Packages\Anthropic.ClaudeCode_*'), Found) then
  begin
    Result := True;
    FindClose(Found);
  end;
end;

function Node(Args: String): Integer;
begin
  if not Exec(ExpandConstant('{app}\current\devpit-node.exe'), Args, '', SW_HIDE, ewWaitUntilTerminated, Result) then
    Result := -1;
end;

function NeedsLogin: Boolean;
begin
  if not LoginAsked then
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
  if FileExists(Binary) and not DeleteFile(Binary) then
    RenameFile(Binary, Binary + '.' + GetDateTimeString('yyyymmddhhnnss', #0, #0) + '.old');
  Result := '';
end;

procedure Open(Address: String);
var
  Code: Integer;
begin
  ShellExec('open', Address, '', '', SW_SHOWNORMAL, ewNoWait, Code);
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
    Exec(ExpandConstant('{cmd}'), '/c winget install --id Git.Git --exact --source winget --scope user --silent --accept-package-agreements --accept-source-agreements', '', SW_HIDE, ewWaitUntilTerminated, Code);
  end;
  if WizardIsTaskSelected('claude') then
  begin
    WizardForm.StatusLabel.Caption := CustomMessage('GettingClaude');
    Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), '-NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"', '', SW_HIDE, ewWaitUntilTerminated, Code);
  end;
  WizardForm.StatusLabel.Caption := CustomMessage('Starting');
  if not Exec(ExpandConstant('{app}\versions\{#Version}\devpit-node.exe'), 'service install', '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    SuppressibleMsgBox(CustomMessage('NotStarted'), mbError, MB_OK, IDOK);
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
    { The link alone, never what it leads to. }
    RemoveDir(ExpandConstant('{app}\current'));
  end;
  if CurUninstallStep = usPostUninstall then
  begin
    DelTree(ExpandConstant('{app}\versions'), True, True, True);
    DelTree(ExpandConstant('{app}'), True, True, True);
  end;
end;
