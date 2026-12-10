#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Fetch upstream kroryan/evejs-playerbots-addon, rebase our custom branch onto upstream/main,
  and refresh integration/manifest.json checksums.
#>
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    git fetch upstream
    git checkout custom
    git rebase upstream/main
    if (Get-Command python -ErrorAction SilentlyContinue) {
        python scripts/refresh-manifest.py
    } elseif (Get-Command py -ErrorAction SilentlyContinue) {
        py -3 scripts/refresh-manifest.py
    } else {
        Write-Warning "Python not found locally; run scripts/refresh-manifest.py before deploying."
    }
    git status -s
} finally {
    Pop-Location
}
