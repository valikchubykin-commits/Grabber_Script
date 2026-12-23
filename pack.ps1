$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = $PSScriptRoot
$dest = Join-Path $root "table-parser.zip"
$temp = Join-Path $root ("table-parser-" + [guid]::NewGuid().ToString("N") + ".tmp")
# Distribute only the application and empty templates. Never copy the working directory.
$files = @(
  "run-admin.bat", "server-runner.js", "update-ui.js", "node/node.exe", "admin-app.js", "theme.css", "sidebar.js",
  "xpoker-mtt.js", "activity-store.js", "activity-view.js", "activity-period.js", "activity.css", "club-seen.js", "pick-queue.js",
  "parser.js", "report-store.js", "seating.js", "sheet-sync.js",
  "state-files.js", "bros-alerts.js", "logos/xpoker.png", "logos/pokerbros.png",
  "logos/clubgg.png", "logos/pokerman.png"
)
$guide = "ИНСТРУКЦИЯ.md"
$examples = @{
  "cash/.env.example" = "TELEGRAM_BOT_TOKEN=`nTELEGRAM_CHAT_ID=`n"
  "mtt/.env.bros.example" = "TELEGRAM_BOT_TOKEN=`nTELEGRAM_CHAT_ID=`n"
  "sheet.config.example.json" = '{"dryRun":true,"sheets":[]}'
}
$allowed = $files + @("README.md") + @($examples.Keys)
try {
  $archive = [IO.Compression.ZipFile]::Open($temp, [IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($name in $files + @("README.md")) {
      $sourceName = if ($name -eq "README.md") { $guide } else { $name }
      $source = Join-Path $root $sourceName
      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $source, $name) | Out-Null
    }
    foreach ($name in $examples.Keys) {
      $writer = [IO.StreamWriter]::new($archive.CreateEntry($name).Open())
      try { $writer.Write($examples[$name]) } finally { $writer.Dispose() }
    }
  } finally { $archive.Dispose() }
  $check = [IO.Compression.ZipFile]::OpenRead($temp)
  try {
    if ($check.Entries.Count -ne $allowed.Count) { throw "Unexpected archive contents." }
    foreach ($name in $allowed) {
      if ($check.GetEntry($name).Length -le 0) { throw "Missing or empty file: $name" }
    }
  } finally { $check.Dispose() }
  if (Test-Path -LiteralPath $dest) {
    $old = [IO.Compression.ZipFile]::OpenRead($dest)
    try { $extra = @($old.Entries | Where-Object { $allowed -notcontains $_.FullName }) }
    finally { $old.Dispose() }
    if ($extra.Count) {
      $private = Join-Path $root ("old-archive-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".private")
      [IO.File]::Replace($temp, $dest, $private)
      Write-Warning "Old archive may contain private settings. Keep it local: $private"
    } else {
      [IO.File]::Replace($temp, $dest, [NullString]::Value)
    }
  } else {
    [IO.File]::Move($temp, $dest)
  }
  Write-Output ("Archive is ready: " + $dest)
} finally {
  if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
}
