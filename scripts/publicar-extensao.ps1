#Requires -Version 5.1
<#
.SYNOPSIS
  Publica a extensao Convenus (pasta extension/) pra atualizacao automatica.
  Gera convenus-ext-<versao>.zip (SEM config.local.json: a chave de admin nunca sai do PC),
  manda pra VPS em /var/www/convenus-ext e troca o versao.json por ultimo.
  As instalacoes pegam a versao nova sozinhas quando o Convenus abre (Atualizar-Extensao.ps1).
  Tambem atualiza dist\Convenus-ext (a copia que o Chrome deste PC carrega), mantendo a config dela.

  Antes de publicar: suba o "version" no extension\manifest.json.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\publicar-extensao.ps1
#>
param(
  [string]$SshHost = 'vps',
  [string]$RemoteDir = '/var/www/convenus-ext',
  [string]$BaseUrl = 'https://convert.amysuu.cloud/extensao'
)
$ErrorActionPreference = 'Stop'
$Repo = Split-Path $PSScriptRoot -Parent
$Src = Join-Path $Repo 'extension'
$Skip = @('config.local.json', 'config.example.json', 'README.md')

$manifest = Get-Content (Join-Path $Src 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = [string]$manifest.version
if ($ver -notmatch '^\d+(\.\d+){1,3}$') { throw "Versao invalida no manifest: $ver" }

# Nao republica a mesma versao com outro conteudo (quem ja tem essa versao nao atualizaria).
try {
  $online = Invoke-RestMethod -Uri "$BaseUrl/versao.json" -TimeoutSec 15 -Headers @{ 'Cache-Control' = 'no-cache' }
  if ($online.version -and ([version]$online.version -ge [version]$ver)) {
    throw "No servidor ja esta a versao $($online.version). Suba o version do manifest.json antes de publicar."
  }
} catch [System.Net.WebException] { <# ainda nao tem versao.json: primeira publicacao #> }

$tmp = Join-Path $env:TEMP ("convenus-pub-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  $zipName = "convenus-ext-$ver.zip"
  $zipPath = Join-Path $tmp $zipName
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
  try {
    Get-ChildItem -Path $Src -Recurse -File | Where-Object { $Skip -notcontains $_.Name } | ForEach-Object {
      $rel = $_.FullName.Substring($Src.Length + 1).Replace('\', '/')
      [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, 'Optimal')
    }
  } finally { $zip.Dispose() }

  # Confere que nada com chave entrou no pacote.
  $check = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $names = $check.Entries | ForEach-Object { $_.FullName }
    if ($names | Where-Object { $_ -match 'config\.local|secrets|\.token' }) { throw 'O pacote tem arquivo de chave; parei.' }
    if ($names -notcontains 'manifest.json' -or $names -notcontains 'background.js') { throw 'Pacote incompleto.' }
  } finally { $check.Dispose() }

  $sha = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
  $info = [ordered]@{
    version   = $ver
    file      = $zipName
    sha256    = $sha
    apiBase   = 'https://convert.amysuu.cloud'
    publicado = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  }
  $jsonPath = Join-Path $tmp 'versao.json.novo'
  [IO.File]::WriteAllText($jsonPath, ($info | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))

  # Envia o zip, depois o atualizador e por ultimo o versao.json (troca atomica com mv).
  & scp -q -o BatchMode=yes $zipPath "${SshHost}:$RemoteDir/$zipName"
  if ($LASTEXITCODE) { throw 'scp do zip falhou' }
  foreach ($s in 'Atualizar-Extensao.ps1', 'Ativar-Atualizacao.ps1') {
    & scp -q -o BatchMode=yes (Join-Path $Repo "installer\$s") "${SshHost}:$RemoteDir/$s"
    if ($LASTEXITCODE) { throw "scp do $s falhou" }
  }
  & scp -q -o BatchMode=yes $jsonPath "${SshHost}:$RemoteDir/versao.json.novo"
  if ($LASTEXITCODE) { throw 'scp do versao.json falhou' }
  # (sem aspas dentro do comando: o PowerShell 5.1 estraga aspas passadas pro ssh)
  & ssh -o BatchMode=yes $SshHost "cd $RemoteDir && test `$(sha256sum $zipName | cut -c1-64) = $sha && mv -f versao.json.novo versao.json && (ls -1t convenus-ext-*.zip | tail -n +4 | xargs -r rm -f) && echo ok"
  if ($LASTEXITCODE) { throw 'troca do versao.json na VPS falhou' }

  # Copia deste PC (dist\Convenus-ext), mantendo o config.local.json dela.
  $dist = Join-Path $Repo 'dist\Convenus-ext'
  if (Test-Path $dist) {
    Get-ChildItem -Path $Src -Recurse -File | Where-Object { $Skip -notcontains $_.Name } | ForEach-Object {
      $dest = Join-Path $dist $_.FullName.Substring($Src.Length + 1)
      New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
      Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
    }
  }

  Write-Host "Publicada a versao $ver ($zipName, sha256 $($sha.Substring(0,12))...)" -ForegroundColor Green
  Write-Host "As instalacoes atualizam quando o Convenus abrir de novo." -ForegroundColor Green
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
