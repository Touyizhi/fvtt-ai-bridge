$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (!(Test-Path '.bridge/capture-env/Scripts/python.exe')) {
    & python -m venv .bridge/capture-env
    if ($LASTEXITCODE) { throw 'Python environment creation failed' }
}
& .bridge/capture-env/Scripts/python.exe -m pip install -r capture/requirements.txt
if ($LASTEXITCODE) { throw 'Capture dependencies installation failed' }
