# Kept so existing PowerShell calls work; the launcher is review.js.
& node (Join-Path $PSScriptRoot 'review.js') @args
exit $LASTEXITCODE
