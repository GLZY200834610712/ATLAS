# ATLAS 启动器构建脚本（v1.4+）
#
# 作用：在数据根目录（默认 E:\ATLAS）第一级生成一个可双击的 ATLAS.exe 启动器，
# 它只负责启动 01-程序\ATLAS\ATLAS.exe（真正的 Electron 程序），
# 不复制、不移动程序本体，也不读写用户数据与 API Key。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\make-launcher.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\make-launcher.ps1 -Root "D:\ATLAS"
#
# 重新打包（scripts/package-app.mjs）后启动器仍然有效：程序路径不变。

param(
  [string]$Root = 'E:\ATLAS'
)

$ErrorActionPreference = 'Stop'

$programDir = Join-Path $Root '01-程序\ATLAS'
$targetExe  = Join-Path $programDir 'ATLAS.exe'
if (-not (Test-Path -LiteralPath $targetExe)) {
  throw "未找到程序：$targetExe（请先运行 scripts/package-app.mjs）"
}

$iconCandidates = @(
  (Join-Path $programDir 'ATLAS.ico'),
  (Join-Path $Root '02-源码\atlas\assets\ATLAS.ico')
)
$icon = $iconCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $icon) { throw '未找到 ATLAS.ico 图标文件' }

$cscCandidates = @(
  'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
  'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) { throw '未找到 .NET Framework csc.exe，无法编译启动器' }

$work = Join-Path ([System.IO.Path]::GetTempPath()) ('atlas-launcher-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$source = Join-Path $work 'AtlasLauncher.cs'
$outExe = Join-Path $Root 'ATLAS.exe'

$code = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("ATLAS 学习笔记")]
[assembly: AssemblyDescription("ATLAS 启动器：启动 01-程序\\ATLAS\\ATLAS.exe")]
[assembly: AssemblyProduct("ATLAS")]
[assembly: AssemblyCompany("ATLAS")]
[assembly: AssemblyFileVersion("1.6.3.0")]
[assembly: AssemblyVersion("1.6.3.0")]

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        try
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string programDir = Path.Combine(baseDir, "01-程序", "ATLAS");
            string target = Path.Combine(programDir, "ATLAS.exe");
            if (!File.Exists(target))
            {
                MessageBox.Show(
                    "未找到 ATLAS 程序：\r\n" + target +
                    "\r\n\r\n请确认 01-程序\\ATLAS 文件夹完整，或重新运行打包脚本。",
                    "ATLAS",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return;
            }

            var startInfo = new ProcessStartInfo(target)
            {
                WorkingDirectory = programDir,
                UseShellExecute = true
            };
            Process.Start(startInfo);
        }
        catch (Exception error)
        {
            MessageBox.Show(
                "ATLAS 启动失败：\r\n" + error.Message,
                "ATLAS",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }
}
'@

try {
  [System.IO.File]::WriteAllText($source, $code, (New-Object System.Text.UTF8Encoding($false)))
  $cscArgs = @(
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/platform:anycpu',
    "/out:$outExe",
    "/win32icon:$icon",
    '/r:System.dll',
    '/r:System.Windows.Forms.dll',
    $source
  )
  & $csc @cscArgs
  if ($LASTEXITCODE -ne 0) { throw "csc 编译失败，exit=$LASTEXITCODE" }
  Write-Host "[launcher] 已生成：$outExe（$((Get-Item -LiteralPath $outExe).Length) bytes）"
  Write-Host "[launcher] 目标程序：$targetExe"
  Write-Host "[launcher] 图标：$icon"
}
finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}


