#Requires -Version 5.1
<#
.SYNOPSIS
  Atualiza a extensao Convenus desta maquina a partir do servidor (convert.amysuu.cloud/extensao).
  Roda sozinho toda vez que o Convenus abre (Start-Convenus.ps1 chama antes de abrir o Chrome).
  - Baixa so se a versao do servidor for mais nova que a instalada.
  - Confere o sha256 do pacote e a versao do manifest antes de trocar.
  - Nunca mexe no config.local.json (a chave de admin fica so na maquina), so garante o endereco novo.
  - Guarda a versao anterior em extension.anterior e volta pra ela se a troca falhar no meio.
  Nunca derruba quem chamou: qualquer erro vira uma linha no atualizacao.log.
#>
param([switch]$Silencioso)

$ErrorActionPreference = 'Stop'
$Base = 'https://convert.amysuu.cloud/extensao'
$ApiNovo = 'https://convert.amysuu.cloud'
$InstallDir = Join-Path $env:LOCALAPPDATA 'Convenus'
$ExtDir = Join-Path $InstallDir 'extension'
$Backup = Join-Path $InstallDir 'extension.anterior'
$LogFile = Join-Path $InstallDir 'atualizacao.log'
$Guardar = @('config.local.json')

function Write-Log([string]$msg) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
  try {
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    $all = Get-Content $LogFile -Encoding UTF8
    if ($all.Count -gt 300) { $all | Select-Object -Last 200 | Set-Content $LogFile -Encoding UTF8 }
  } catch {}
  if (-not $Silencioso) { Write-Host $msg }
}

# Endereco antigo (saygabbis.cloud, vencido em 05/12/2026) -> novo, sem tocar na chave.
function Repair-ApiBase {
  foreach ($f in @((Join-Path $ExtDir 'config.local.json'), (Join-Path $InstallDir 'secrets.local.json'))) {
    if (-not (Test-Path $f)) { continue }
    $bytes = [IO.File]::ReadAllBytes($f)
    $bom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
    $text = [IO.File]::ReadAllText($f)
    $new = $text -replace 'https?://(convert|convenus)\.saygabbis\.cloud/?', $ApiNovo
    if ($f -like '*config.local.json' -and $new -notmatch '"apiBase"') {
      $obj = $new | ConvertFrom-Json
      $obj | Add-Member -NotePropertyName apiBase -NotePropertyValue $ApiNovo -Force
      $new = $obj | ConvertTo-Json -Depth 6
    }
    if ($new -ne $text) {
      Copy-Item -LiteralPath $f -Destination "$f.antes-amysuu" -Force
      [IO.File]::WriteAllText($f, $new, (New-Object Text.UTF8Encoding($bom)))
      Write-Log "endereco trocado para $ApiNovo em $(Split-Path $f -Leaf)"
    }
  }
}

function Get-InstalledVersion {
  $mf = Join-Path $ExtDir 'manifest.json'
  if (-not (Test-Path $mf)) { return [version]'0.0' }
  try { return [version]((Get-Content $mf -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch { return [version]'0.0' }
}

function Copy-Tree([string]$from, [string]$to) {
  Get-ChildItem -LiteralPath $from -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($from.Length + 1)
    if ($Guardar -contains $rel) { return }
    $dest = Join-Path $to $rel
    New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
    Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
  }
}

$tmp = $null
try {
  if (-not (Test-Path $ExtDir)) { Write-Log "nao achei $ExtDir; nada a atualizar"; return }
  Repair-ApiBase

  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $info = Invoke-RestMethod -Uri "$Base/versao.json" -TimeoutSec 15 -Headers @{ 'Cache-Control' = 'no-cache' }
  if ([string]$info.version -notmatch '^\d+(\.\d+){1,3}$') { throw "versao.json com versao estranha" }
  if ([string]$info.file -notmatch '^convenus-ext-[0-9.]+\.zip$') { throw "versao.json com arquivo estranho" }
  if ([string]$info.sha256 -notmatch '^[0-9a-fA-F]{64}$') { throw "versao.json sem sha256" }

  $atual = Get-InstalledVersion
  $nova = [version]$info.version
  if ($nova -le $atual) { Write-Log "extensao em dia (versao $atual)"; return }

  $tmp = Join-Path $env:TEMP ("convenus-upd-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $zip = Join-Path $tmp 'ext.zip'
  Invoke-WebRequest -Uri "$Base/$($info.file)" -OutFile $zip -UseBasicParsing -TimeoutSec 90
  $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
  if ($hash -ne ([string]$info.sha256).ToLower()) { throw "o pacote baixado nao bate com o sha256 do servidor" }

  $unz = Join-Path $tmp 'ext'
  Expand-Archive -LiteralPath $zip -DestinationPath $unz -Force
  $mfNovo = Join-Path $unz 'manifest.json'
  if (-not (Test-Path $mfNovo) -or -not (Test-Path (Join-Path $unz 'background.js'))) { throw "pacote sem manifest.json/background.js" }
  if ([version]((Get-Content $mfNovo -Raw -Encoding UTF8 | ConvertFrom-Json).version) -ne $nova) { throw "a versao dentro do pacote nao confere" }

  # Guarda a atual e troca. Se falhar no meio, volta a anterior.
  if (Test-Path $Backup) { Remove-Item -LiteralPath $Backup -Recurse -Force }
  Copy-Item -LiteralPath $ExtDir -Destination $Backup -Recurse -Force
  try {
    Get-ChildItem -LiteralPath $ExtDir -Force | Where-Object { $Guardar -notcontains $_.Name } | Remove-Item -Recurse -Force
    Copy-Tree $unz $ExtDir
  } catch {
    Get-ChildItem -LiteralPath $ExtDir -Force | Where-Object { $Guardar -notcontains $_.Name } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Copy-Tree $Backup $ExtDir
    throw "troca falhou e voltei a versao $atual ($($_.Exception.Message))"
  }
  Write-Log "extensao atualizada de $atual para $nova"
} catch {
  Write-Log "atualizacao nao rodou: $($_.Exception.Message)"
} finally {
  if ($tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
