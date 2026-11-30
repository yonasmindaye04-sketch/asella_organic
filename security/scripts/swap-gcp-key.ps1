<#
.SYNOPSIS
    Swap the Google service-account credential used by the Sheets integration.

.DESCRIPTION
    Reads a new service-account JSON key and updates the three Google values in
    the backend .env file (GOOGLE_SERVICE_ACCOUNT_JSON, GOOGLE_PRIVATE_KEY and
    GOOGLE_SERVICE_ACCOUNT_EMAIL). It backs up .env first and never prints key
    material.

    It does NOT delete the old key in Google Cloud. Run the verification step in
    security/runbooks/ASE-2026-004-gcp-key-rotation.md before deleting the old
    key.

.PARAMETER NewKeyPath
    Path to the newly created service-account JSON key.

.PARAMETER EnvPath
    Path to the .env file to update. Defaults to <repo>\.env.

.EXAMPLE
    .\security\scripts\swap-gcp-key.ps1 -NewKeyPath C:\keys\new-key.json
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$NewKeyPath,

    [string]$EnvPath = (Join-Path $PSScriptRoot "..\..\.env")
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $NewKeyPath)) {
    throw "New key not found: $NewKeyPath"
}

$json = Get-Content -LiteralPath $NewKeyPath -Raw | ConvertFrom-Json
if ($json.type -ne "service_account" -or -not $json.private_key -or -not $json.client_email) {
    throw "Not a service-account JSON key (missing type/private_key/client_email)"
}

$envFull = [System.IO.Path]::GetFullPath($EnvPath)
if (-not (Test-Path -LiteralPath $envFull)) {
    throw ".env not found: $envFull"
}

$backup = "$envFull.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item -LiteralPath $envFull -Destination $backup

# Compact JSON on one line; dotenv stores the rest of the line as the value.
$compactJson = $json | ConvertTo-Json -Compress -Depth 10
# dotenv expands \n inside double-quoted values, which is what GoogleAuth needs.
$privateKey = ($json.private_key -replace "`r`n", "`n") -replace "`n", '\n'

$updates = @{
    "GOOGLE_SERVICE_ACCOUNT_JSON"  = $compactJson
    "GOOGLE_PRIVATE_KEY"           = '"' + $privateKey + '"'
    "GOOGLE_SERVICE_ACCOUNT_EMAIL" = $json.client_email
}

$seen = @{}
$output = @(foreach ($line in (Get-Content -LiteralPath $envFull)) {
    $match = [regex]::Match($line, '^\s*([A-Za-z0-9_]+)\s*=')
    if ($match.Success -and $updates.ContainsKey($match.Groups[1].Value)) {
        $key = $match.Groups[1].Value
        $seen[$key] = $true
        "$key=$($updates[$key])"
    }
    else {
        $line
    }
})

foreach ($key in $updates.Keys) {
    if (-not $seen.ContainsKey($key)) {
        $output += "$key=$($updates[$key])"
    }
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($envFull, $output, $utf8NoBom)

Write-Host "Updated:  $envFull"
Write-Host "Backup:   $backup"
Write-Host "Key ID:   $($json.private_key_id)"
Write-Host "Account:  $($json.client_email)"
Write-Host ""
Write-Host "Next: verify the new key before deleting the old one:"
Write-Host "  node security/scripts/verify-gcp-key.mjs --key `"$NewKeyPath`""
