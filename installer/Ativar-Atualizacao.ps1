#Requires -Version 5.1
<#
.SYNOPSIS
  Roda UMA vez numa maquina que ja tem o Convenus instalado (instalador antigo). Nao reinstala nada.
  1. Troca o endereco do servidor para https://convert.amysuu.cloud (sem mexer na chave).
  2. Instala o atualizador e faz o Convenus se atualizar sozinho toda vez que abrir.
  3. Ja atualiza a extensao agora e reabre o Chrome do Convenus (so o perfil dele).
  Pode rodar de novo sem problema. Tambem funciona por linha unica:
    powershell -ExecutionPolicy Bypass -c "irm https://convert.amysuu.cloud/extensao/Ativar-Atualizacao.ps1 | iex"
#>
$ErrorActionPreference = 'Stop'
$Base = 'https://convert.amysuu.cloud/extensao'
$InstallDir = Join-Path $env:LOCALAPPDATA 'Convenus'
$StartPs1 = Join-Path $InstallDir 'Start-Convenus.ps1'
$Vbs = Join-Path $InstallDir 'Start-Convenus-Hidden.vbs'
$Upd = Join-Path $InstallDir 'Atualizar-Extensao.ps1'
$Marca = 'atualizador-convenus'

Write-Host 'Convenus - ativar atualizacao automatica' -ForegroundColor White
if (-not (Test-Path (Join-Path $InstallDir 'extension'))) {
  Write-Host "Nao achei o Convenus instalado em $InstallDir. Nesta maquina use o Instalar.bat." -ForegroundColor Yellow
  return
}
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# 1+2) Atualizador: o que esta ao lado deste script, ou o do servidor (quando rodado por linha unica).
$local = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'Atualizar-Extensao.ps1' } else { '' }
if ($local -and (Test-Path $local)) {
  Copy-Item -LiteralPath $local -Destination $Upd -Force
} else {
  Invoke-WebRequest -Uri "$Base/Atualizar-Extensao.ps1" -OutFile $Upd -UseBasicParsing -TimeoutSec 30
}
Write-Host "  atualizador em $Upd" -ForegroundColor Green

# Liga o atualizador no inicio do Convenus (antes de abrir o Chrome).
if (Test-Path $StartPs1) {
  $txt = [IO.File]::ReadAllText($StartPs1)
  if ($txt -match $Marca) {
    Write-Host '  o inicio do Convenus ja chama o atualizador' -ForegroundColor Green
  } elseif ($txt -match '(?m)^\$chrome = Get-ChromePath') {
    $bloco = "# $Marca`: atualiza a extensao antes de abrir o Chrome`r`n" +
             "`$upd = Join-Path `$InstallDir 'Atualizar-Extensao.ps1'`r`n" +
             "if (Test-Path `$upd) { try { & `$upd -Silencioso } catch {} }`r`n"
    $m = [regex]::Match($txt, '(?m)^\$chrome = Get-ChromePath')
    $novo = $txt.Insert($m.Index, $bloco)
    Copy-Item -LiteralPath $StartPs1 -Destination "$StartPs1.antes-atualizador" -Force
    [IO.File]::WriteAllText($StartPs1, $novo, (New-Object Text.UTF8Encoding($true)))
    Write-Host '  inicio do Convenus agora atualiza a extensao sozinho' -ForegroundColor Green
  } else {
    Write-Host '  nao reconheci o Start-Convenus.ps1; a atualizacao so vai rodar quando chamada a mao' -ForegroundColor Yellow
  }
} else {
  Write-Host '  sem Start-Convenus.ps1 nesta maquina; a atualizacao so vai rodar quando chamada a mao' -ForegroundColor Yellow
}

# 3) Atualiza agora (tambem troca o endereco) e reabre o Chrome do Convenus.
& $Upd
if (Test-Path $Vbs) {
  Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$Vbs`""
  Write-Host '  reabrindo o Chrome do Convenus (so o perfil dele) com a versao nova' -ForegroundColor Green
}
Write-Host ''
Write-Host 'Pronto. Daqui pra frente o Convenus se atualiza sozinho toda vez que abrir.' -ForegroundColor Green
