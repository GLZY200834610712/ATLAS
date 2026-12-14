# ATLAS v1.7.2 · Word 真实分页校验（Word COM）
#
# 对 `04-输出/Word/v1.7验收` 下生成的 docx 用本机 Microsoft Word 打开：
# - ComputeStatistics(wdStatisticPages) 取得 Word 真实渲染页数；
# - 可选另存 PDF（-SavePdf；大文档 SaveAs2 在本机偶发卡住，默认关闭，仅取页数）；
# - 从 docx 封面读取 `PAGES`/`DOC PAGES` 估算值，记录偏差；
# - 结果写入 `09-技术文档/验收v1.7/word-pages.json`（UTF-8 无 BOM）。
#
# 用法：
#   pwsh -File scripts/verify-v17-word-pages.ps1
#   pwsh -File scripts/verify-v17-word-pages.ps1 -SavePdf
#
# 注意：需要本机安装 Microsoft Word；运行前不要有其他 Word 文档正在编辑。

param([switch]$SavePdf)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$docDir = 'E:\ATLAS\04-输出\Word\v1.7验收'
$evidenceDir = 'E:\ATLAS\09-技术文档\验收v1.7'
$pdfDir = Join-Path $docDir 'pdf'
New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null
if ($SavePdf) { New-Item -ItemType Directory -Force -Path $pdfDir | Out-Null }

if (-not (Test-Path $docDir)) {
  Write-Error "找不到验收文档目录：$docDir"
}

$files = Get-ChildItem -Path $docDir -Filter '*.docx' -File | Sort-Object Name
if ($files.Count -eq 0) {
  Write-Error '验收目录下没有 docx 文件'
}

$word = $null
$results = @()
$startedAt = Get-Date
$logFile = Join-Path $evidenceDir 'word-pages.log'
[System.IO.File]::WriteAllText($logFile, '', (New-Object System.Text.UTF8Encoding($false)))
function Write-Log([string]$line) {
  Add-Content -Path $logFile -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $line) -Encoding UTF8
}
# 读取 docx 封面里的 `PAGES`/`DOC PAGES` 两遍估算值（Word 实际页数不受此值影响）
function Get-CoverPages([string]$docxPath) {
  try {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($docxPath)
    try {
      $entry = $zip.Entries | Where-Object { $_.FullName -eq 'word/document.xml' } | Select-Object -First 1
      if ($entry -eq $null) { return $null }
      $reader = New-Object System.IO.StreamReader($entry.Open())
      try { $xml = $reader.ReadToEnd() } finally { $reader.Close() }
    } finally { $zip.Dispose() }
    $text = [regex]::Replace($xml, '<[^>]+>', '|')
    $text = [regex]::Replace($text, '\|+', '|')
    $head = $text.Substring(0, [Math]::Min(2000, $text.Length))
    $m = [regex]::Match($head, '(?:DOC PAGES|PAGES)\|(\d+)\s*页')
    if ($m.Success) { return [int]$m.Groups[1].Value }
    return $null
  } catch {
    return $null
  }
}
try {
  $word = New-Object -ComObject Word.Application
  $word.Visible = $false
  $word.DisplayAlerts = 0
  foreach ($file in $files) {
    $itemStarted = Get-Date
    $doc = $null
    Write-Log ("开始：{0}" -f $file.Name)
    try {
      $doc = $word.Documents.Open($file.FullName, $false, $true)
      Write-Log ("已打开：{0}（{1} ms）" -f $file.Name, [int]((Get-Date) - $itemStarted).TotalMilliseconds)
      $pages = $doc.ComputeStatistics(2) # wdStatisticPages
      $words = $doc.ComputeStatistics(0) # wdStatisticWords
      $estimate = Get-CoverPages($file.FullName)
      $deviation = if ($estimate -eq $null) { $null } else { $pages - $estimate }
      Write-Log ("页数：{0} -> {1} 页（封面估算 {2}，偏差 {3}）" -f $file.Name, $pages, $estimate, $deviation)
      $pdfPath = $null
      if ($SavePdf) {
        $pdfPath = Join-Path $pdfDir ($file.BaseName + '.pdf')
        if (Test-Path $pdfPath) { Remove-Item $pdfPath -Force }
        $doc.SaveAs2($pdfPath, 17) # wdFormatPDF
        Write-Log ("已存 PDF：{0}" -f $file.Name)
      }
      $results += [pscustomobject]@{
        file = $file.Name
        bytes = $file.Length
        estimatedCoverPages = $estimate
        wordPages = $pages
        deviation = $deviation
        wordCount = $words
        pdf = $pdfPath
        pdfBytes = if ($pdfPath -and (Test-Path $pdfPath)) { (Get-Item $pdfPath).Length } else { 0 }
        openMs = [int]((Get-Date) - $itemStarted).TotalMilliseconds
        ok = $true
        error = $null
      }
      Write-Host ("[word] {0} -> {1} 页" -f $file.Name, $pages)
    } catch {
      $results += [pscustomobject]@{
        file = $file.Name
        bytes = $file.Length
        estimatedCoverPages = $null
        wordPages = $null
        deviation = $null
        wordCount = $null
        pdf = $null
        pdfBytes = 0
        openMs = [int]((Get-Date) - $itemStarted).TotalMilliseconds
        ok = $false
        error = $_.Exception.Message
      }
      Write-Warning ("[word] {0} 校验失败：{1}" -f $file.Name, $_.Exception.Message)
    } finally {
      if ($doc -ne $null) {
        $doc.Close($false)
        [System.Runtime.InteropServices.Marshal]::ReleaseComObject($doc) | Out-Null
      }
    }
  }
} finally {
  if ($word -ne $null) {
    $word.Quit()
    [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null
  }
}

$summary = [pscustomobject]@{
  schema = 1
  version = '1.7.2'
  checkedAt = (Get-Date).ToString('o')
  durationMs = [int]((Get-Date) - $startedAt).TotalMilliseconds
  directory = $docDir
  files = $results
  ok = @($results | Where-Object { -not $_.ok }).Count -eq 0
}
$jsonPath = Join-Path $evidenceDir 'word-pages.json'
$jsonText = $summary | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($jsonPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
Write-Host ('[word] 证据：' + (Join-Path $evidenceDir 'word-pages.json'))
if (-not $summary.ok) { exit 1 }
