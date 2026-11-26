<#
  Tio Gu Deck - gera o instalador (Setup .exe) e a versão portátil (.zip).

  Requisitos (só para quem GERA o instalador, não para o usuário final):
    - Windows + PowerShell 5.1 ou 7
    - Node.js/npm (para instalar as dependências do app)
    - Inno Setup 6 (https://jrsoftware.org/isinfo.php)  -> ISCC.exe

  Uso:
    powershell -ExecutionPolicy Bypass -File installer\build.ps1
    (opções: -SkipSetup  só gera o zip;  -NodeVersion v22.12.0  fixa a versão do Node)

  Resultado em installer\out\:
    TioGuDeck-Setup-<versão>.exe
    TioGuDeck-<versão>-portatil.zip

  O Node.js oficial (nodejs.org) é baixado e embutido, com verificação SHA-256,
  então o usuário final NÃO precisa instalar Node nem rodar npm.
#>
param(
  [switch]$SkipSetup,
  [string]$NodeVersion = ''      # vazio = último Node 22 LTS
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Here  = $PSScriptRoot
$Root  = Split-Path -Parent $Here
$Pkg   = Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json
$Ver   = $Pkg.version
$Build = Join-Path $Here 'build\TioGuDeck'
$Out   = Join-Path $Here 'out'
$Cache = Join-Path $Here 'build\cache'

Write-Host "== Tio Gu Deck $Ver ==" -ForegroundColor Cyan
if (Test-Path $Build) { Remove-Item $Build -Recurse -Force }
New-Item -ItemType Directory -Force -Path $Build, $Out, $Cache, (Join-Path $Build 'node'), (Join-Path $Build 'app') | Out-Null

# ---------------------------------------------------------------
# 1) Node.js oficial (win-x64), com checagem SHA-256
# ---------------------------------------------------------------
$distBase = if ($NodeVersion) { "https://nodejs.org/dist/$NodeVersion" } else { 'https://nodejs.org/dist/latest-v22.x' }
Write-Host "Node: $distBase"
$sums = (Invoke-WebRequest -UseBasicParsing "$distBase/SHASUMS256.txt").Content
$line = ($sums -split "`n") | Where-Object { $_ -match 'node-v[\d.]+-win-x64\.zip\s*$' } | Select-Object -First 1
if (-not $line) { throw 'Não achei o node win-x64.zip no SHASUMS256.txt' }
$expected, $zipName = ($line.Trim() -split '\s+')
$zipPath = Join-Path $Cache $zipName
if (-not (Test-Path $zipPath)) {
  Write-Host "Baixando $zipName..."
  Invoke-WebRequest -UseBasicParsing "$distBase/$zipName" -OutFile $zipPath
}
$actual = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected.ToLower()) { Remove-Item $zipPath -Force; throw "SHA-256 não confere para $zipName" }
$unz = Join-Path $Cache ($zipName -replace '\.zip$', '')
if (-not (Test-Path $unz)) { Expand-Archive $zipPath -DestinationPath $Cache -Force }
Copy-Item (Join-Path $unz 'node.exe') (Join-Path $Build 'node\node.exe')
Copy-Item (Join-Path $unz 'LICENSE')  (Join-Path $Build 'node\LICENSE.txt')
Write-Host "Node embutido: $zipName (SHA-256 ok)"

# ---------------------------------------------------------------
# 2) Arquivos do app + dependências de produção
# ---------------------------------------------------------------
$appFiles = 'server.js','index.html','editor.html','keybridge.ps1','package.json','package-lock.json','config.example.json','LICENSE','README.md'
foreach ($f in $appFiles) { Copy-Item (Join-Path $Root $f) (Join-Path $Build "app\$f") }
Copy-Item (Join-Path $Root 'assets') (Join-Path $Build 'app\assets') -Recurse
Push-Location (Join-Path $Build 'app')
try {
  & npm ci --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'npm ci falhou' }
} finally { Pop-Location }

# Sanidade: o servidor precisa pelo menos compilar com o Node embutido
& (Join-Path $Build 'node\node.exe') --check (Join-Path $Build 'app\server.js')
if ($LASTEXITCODE -ne 0) { throw 'server.js não compila com o Node embutido' }

# Atalho da versão portátil (abre minimizado e já abre o editor no navegador)
$cmd = @'
@echo off
rem Tio Gu Deck (versao portatil). Para desligar, feche a janela "Tio Gu Deck" na barra de tarefas.
cd /d "%~dp0app"
start "Tio Gu Deck" /min "%~dp0node\node.exe" "%~dp0app\server.js" --open
'@
Set-Content -Path (Join-Path $Build 'Abrir Tio Gu Deck.cmd') -Value ($cmd -replace "`r?`n", "`r`n") -Encoding ASCII -NoNewline

# ---------------------------------------------------------------
# 3) Zip portátil
# ---------------------------------------------------------------
$zipOut = Join-Path $Out "TioGuDeck-$Ver-portatil.zip"
if (Test-Path $zipOut) { Remove-Item $zipOut -Force }
Compress-Archive -Path $Build -DestinationPath $zipOut -CompressionLevel Optimal
Write-Host "OK: $zipOut" -ForegroundColor Green

# ---------------------------------------------------------------
# 4) Setup .exe (Inno Setup)
# ---------------------------------------------------------------
if ($SkipSetup) { return }
$iscc = @(
  (Get-Command iscc.exe -ErrorAction SilentlyContinue | ForEach-Object Source),
  "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
  "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
  "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $iscc) { throw 'ISCC.exe (Inno Setup 6) não encontrado. Instale em https://jrsoftware.org/isinfo.php ou rode com -SkipSetup.' }
& $iscc "/DAppVersion=$Ver" "/DSourceDir=$Build" "/O$Out" (Join-Path $Here 'TioGuDeck.iss')
if ($LASTEXITCODE -ne 0) { throw 'Inno Setup falhou' }
Write-Host "OK: $(Join-Path $Out "TioGuDeck-Setup-$Ver.exe")" -ForegroundColor Green
