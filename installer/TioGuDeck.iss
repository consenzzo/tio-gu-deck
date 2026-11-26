; ============================================================
; Tio Gu Deck - script do Inno Setup 6
; Gerado por installer\build.ps1 (que passa AppVersion e SourceDir).
; A pasta SourceDir contém:  node\node.exe  +  app\ (server.js, html, assets, node_modules)
; Os dados do usuário (config, ícones, sons) ficam em %APPDATA%\TioGuDeck
; e NÃO são apagados ao desinstalar nem ao atualizar.
; ============================================================
#define AppName "Tio Gu Deck"
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "build\TioGuDeck"
#endif
#define NodeExe "{app}\node\node.exe"
#define ServerJs "{app}\app\server.js"

[Setup]
AppId={{8F3C2A51-6B7E-4D2C-9C1A-7E5B3D9F0A42}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Tio Gu Trades
VersionInfoVersion={#AppVersion}
DefaultDirName={autopf}\Tio Gu Deck
DefaultGroupName=Tio Gu Deck
DisableProgramGroupPage=yes
OutputDir=out
OutputBaseFilename=TioGuDeck-Setup-{#AppVersion}
SetupIconFile={#SourceDir}\app\assets\icon.ico
UninstallDisplayIcon={app}\app\assets\icon.ico
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
CloseApplications=yes
RestartApplications=no
UsedUserAreasWarning=no

[Languages]
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
brazilianportuguese.AutoStart=Abrir o Tio Gu Deck junto com o Windows
brazilianportuguese.StartupGroup=Inicialização:
brazilianportuguese.LaunchNow=Abrir o Tio Gu Deck agora
brazilianportuguese.Firewall=Liberando o Tio Gu Deck no Firewall (rede privada)...
english.AutoStart=Start Tio Gu Deck with Windows
english.StartupGroup=Startup:
english.LaunchNow=Open Tio Gu Deck now
english.Firewall=Allowing Tio Gu Deck through the firewall (private network)...

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "autostart"; Description: "{cm:AutoStart}"; GroupDescription: "{cm:StartupGroup}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; Abre minimizado (a janela "Tio Gu Deck" fica na barra de tarefas; fechar = desligar)
Name: "{group}\Tio Gu Deck"; Filename: "{#NodeExe}"; Parameters: """{#ServerJs}"" --open"; WorkingDir: "{app}\app"; IconFilename: "{app}\app\assets\icon.ico"; Flags: runminimized
Name: "{group}\Desinstalar Tio Gu Deck"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Tio Gu Deck"; Filename: "{#NodeExe}"; Parameters: """{#ServerJs}"" --open"; WorkingDir: "{app}\app"; IconFilename: "{app}\app\assets\icon.ico"; Flags: runminimized; Tasks: desktopicon
; Com o Windows: sobe minimizado, sem abrir o navegador
Name: "{userstartup}\Tio Gu Deck"; Filename: "{#NodeExe}"; Parameters: """{#ServerJs}"""; WorkingDir: "{app}\app"; IconFilename: "{app}\app\assets\icon.ico"; Flags: runminimized; Tasks: autostart

[Run]
; Libera a porta para o iPad/celular na rede PRIVADA (evita o aviso do Firewall)
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""Tio Gu Deck"""; Flags: runhidden waituntilterminated
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""Tio Gu Deck"" dir=in action=allow program=""{#NodeExe}"" enable=yes profile=private,domain"; StatusMsg: "{cm:Firewall}"; Flags: runhidden waituntilterminated
Filename: "{#NodeExe}"; Parameters: """{#ServerJs}"" --open"; WorkingDir: "{app}\app"; Description: "{cm:LaunchNow}"; Flags: postinstall nowait skipifsilent runminimized

[UninstallRun]
; Para o servidor (só o node desta instalação) e remove a regra do Firewall
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -Command ""Get-Process node -ErrorAction SilentlyContinue | Where-Object {{ $_.Path -like '{app}\node\*' } | Stop-Process -Force"""; Flags: runhidden waituntilterminated; RunOnceId: "StopServer"
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""Tio Gu Deck"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveFirewall"

[Code]
// Antes de atualizar, encerra uma instância rodando desta mesma instalação
procedure StopRunningServer();
var
  ResultCode: Integer;
begin
  Exec('powershell.exe',
    '-NoProfile -ExecutionPolicy Bypass -Command "Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like ''' + ExpandConstant('{app}') + '\node\*'' } | Stop-Process -Force"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningServer();
  Result := '';
end;
