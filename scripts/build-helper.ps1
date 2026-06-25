$ErrorActionPreference = 'Stop'

$source = Join-Path $PSScriptRoot 'windivert-helper.cs'
$output = Join-Path $PSScriptRoot 'windivert-helper.exe'
$cscCandidates = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)

$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) {
  throw 'csc.exe was not found. Install .NET Framework 4.x Developer Pack or Windows SDK.'
}

& $csc /nologo /optimize+ /platform:x64 /target:exe /out:$output $source
if ($LASTEXITCODE -ne 0) {
  throw "WinDivert helper build failed with exit code $LASTEXITCODE"
}

Write-Host "Built $output"
