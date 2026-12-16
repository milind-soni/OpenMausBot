# Points a tool at this checkout's own scratch folder, so a build never writes to %TEMP% or %LOCALAPPDATA%.
#
#   . .\scripts\local-cache.ps1              # in this shell, keeping the variables
#   pnpm env:local                            # prints where the scratch is
#   pnpm env:local -- pnpm build              # runs one command in the configured environment
#
# Every cache the repo's tooling uses goes into target\cache and every temp file into target\tmp, both inside the
# checkout. A contributor on a small disk keeps the system drive free, and a machine that is wiped of %TEMP% mid-build
# does not lose a half-written file. `target/` is ignored by git, so none of it can reach a pull request.
#
# A script run as `.\scripts\local-cache.ps1` sets the variables in its own process, and that process ends with the
# script. Dot-source it (`. .\scripts\local-cache.ps1`) to keep them in the shell you are in, or hand it a command to
# run, which it runs in the environment it set up.

$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$tmp = Join-Path $repo "target\tmp"
$cache = Join-Path $repo "target\cache"
New-Item -ItemType Directory -Force -Path $tmp, $cache | Out-Null

$env:TMPDIR = $tmp
$env:TEMP = $tmp
$env:TMP = $tmp

$env:npm_config_cache = Join-Path $cache "npm"
$env:PNPM_HOME = Join-Path $cache "pnpm"
$env:PNPM_STORE_PATH = Join-Path $cache "pnpm-store"
$env:PIP_CACHE_DIR = Join-Path $cache "pip"
$env:CARGO_HOME = Join-Path $cache "cargo"
$env:GOCACHE = Join-Path $cache "go"
$env:GRADLE_USER_HOME = Join-Path $cache "gradle"
$env:XDG_CACHE_HOME = Join-Path $cache "xdg"
# The GitHub CLI keeps its login in its own config folder, and the server reads that folder to tell whether the
# person is signed in. Pointing XDG_CONFIG_HOME at the checkout would hide a login that is in %AppData%, so the
# folder the CLI already uses is named here instead and left where it is.
$env:GH_CONFIG_DIR = if ($env:GH_CONFIG_DIR) { $env:GH_CONFIG_DIR } elseif ($env:AppData) { Join-Path $env:AppData "GitHub CLI" } else { Join-Path $env:USERPROFILE ".config\gh" }
$env:COREPACK_HOME = Join-Path $cache "corepack"
$env:VITEST_CACHE_DIR = Join-Path $cache "vitest"
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cache "playwright"
$env:UV_CACHE_DIR = Join-Path $cache "uv"
# rustup's home holds the installed toolchains and the person's own settings, not
# disposable cache, so it stays where it is. Cargo's own cache is redirected above.

if ($args.Count -gt 0) {
  # The command runs with the variables above, in this process, so it sees the scratch folder.
  # The arguments are passed as they came in, so a flag the command takes is not read as one of this script's.
  & $args[0] @($args | Select-Object -Skip 1)
  exit $LASTEXITCODE
}

Write-Host "temp:    $tmp" -ForegroundColor DarkGray
Write-Host "caches:  $cache" -ForegroundColor DarkGray
Write-Host "Dot-source this script, or run a command with `pnpm env:local -- <command>`, to keep these." -ForegroundColor DarkGray
