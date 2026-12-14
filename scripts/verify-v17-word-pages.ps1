# ATLAS v1.7.0 · Word 真实分页校验（Word COM）
#
# 对 `04-输出/Word/v1.7验收` 下生成的 docx 用本机 Microsoft Word 打开：
# - ComputeStatistics(wdStatisticPages) 取得 Word 真实渲染页数；
# - 另存 PDF 到同一验收目录，供人工/截图核对；
# - 结果写入 `09-技术文档/验收v1.7/word-pages.json`。
#
# 用法：
#   pwsh -File scripts/verify-v17-word-pages.ps1
#
# 注意：需要本机安装 Microsoft Word；运行前不要有其他 Word 文档正在编辑。

$ErrorActionPreference = 'Stop'
$docDir = 'E:\ATLAS\04-输出\Word\v1.7验收'
$evidenceDir = 'E:\ATLAS\09-技术文档\验收v1.7'
$pdfDir = Join-Path $docDir 'pdf'
New-Item -ItemType Directory -Force -Path $evidenceDir, $pdfDir | Out-Null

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
function Write-Log([string]$line) {
  Add-Content -Path $logFile -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $line) -Encoding UTF8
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
      Write-Log ("页数：{0} -> {1} 页" -f $file.Name, $pages)
      $pdfPath = Join-Path $pdfDir ($file.BaseName + '.pdf')
      if (Test-Path $pdfPath) { Remove-Item $pdfPath -Force }
      $doc.SaveAs2($pdfPath, 17) # wdFormatPDF
      Write-Log ("已存 PDF：{0}" -f $file.Name)
      $results += [pscustomobject]@{
        file = $file.Name
        bytes = $file.Length
        wordPages = $pages
        wordCount = $words
        pdf = $pdfPath
        pdfBytes = if (Test-Path $pdfPath) { (Get-Item $pdfPath).Length } else { 0 }
        openMs = [int]((Get-Date) - $itemStarted).TotalMilliseconds
        ok = $true
        error = $null
      }
      Write-Host ("[word] {0} -> {1} 页" -f $file.Name, $pages)
    } catch {
      $results += [pscustomobject]@{
        file = $file.Name
        bytes = $file.Length
        wordPages = $null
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
  version = '1.7.0'
  checkedAt = (Get-Date).ToString('o')
  durationMs = [int]((Get-Date) - $startedAt).TotalMilliseconds
  directory = $docDir
  files = $results
  ok = @($results | Where-Object { -not $_.ok }).Count -eq 0
}
$summary | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $evidenceDir 'word-pages.json') -Encoding UTF8
Write-Host ('[word] 证据：' + (Join-Path $evidenceDir 'word-pages.json'))
if (-not $summary.ok) { exit 1 }
