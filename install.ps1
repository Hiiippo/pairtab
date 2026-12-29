# Install, update or remove PairTab on Windows:
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 [install|update|uninstall] [--help]
# Finds a Python 3.9 or newer (yours, else the one Hermes brought) and runs install.py.
$ErrorActionPreference = 'Continue'
$installer = Join-Path $PSScriptRoot 'install.py'
$check = 'import sys; sys.exit(sys.version_info < (3, 9))'

$candidates = @()
foreach ($name in 'py', 'python', 'python3') {
    $found = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { $candidates += $found.Source }
}
$hermesHome = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA 'hermes' }
$candidates += Get-ChildItem -Path (Join-Path $hermesHome 'tools\python-*\python.exe') -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | ForEach-Object { $_.FullName }

foreach ($python in $candidates) {
    # The Microsoft Store's placeholder "python" fails this too.
    & $python -c $check 2>$null
    if ($LASTEXITCODE -eq 0) {
        & $python $installer @args
        exit $LASTEXITCODE
    }
}
Write-Error 'Python 3.9 or newer is needed: https://www.python.org/downloads/'
exit 1
