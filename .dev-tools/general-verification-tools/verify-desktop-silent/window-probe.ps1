# verify-desktop-silent 隐藏窗口探针：枚举本次租约 webview.exe 的顶层窗口。
#
# 输入环境变量：VERIFY_APP_DIR（<tempDir>\app）。
# 输出：单行 JSON，ok / pids / windows / visibleAppWindowCount /
#       tauriWindowVisible / mainWindowHandles / mainWindowHandlesAllowed。
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$appDir = [System.IO.Path]::GetFullPath($env:VERIFY_APP_DIR)
$prefix = $appDir.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
$processes = @(Get-CimInstance Win32_Process -Filter "Name = 'webview.exe'" | Where-Object {
  $path = $_.ExecutablePath
  if (-not $path) { return $false }
  ([System.IO.Path]::GetFullPath($path)).StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
})
$pids = @($processes | ForEach-Object { [uint32]$_.ProcessId })

if ($pids.Count -eq 0) {
  [pscustomobject]@{
    ok = $false
    error = '未找到本次租约 app 目录下的 webview.exe'
    pids = @()
    windows = @()
    visibleAppWindowCount = 0
    tauriWindowVisible = $false
    mainWindowHandles = @()
    mainWindowHandlesAllowed = $false
  } | ConvertTo-Json -Depth 6 -Compress
  exit 0
}

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class WebviewWindowProbe {
    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

    public static string[] List(uint[] pids) {
        var rows = new System.Collections.Generic.List<string>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (Array.IndexOf(pids, pid) < 0) return true;
            var className = new StringBuilder(256);
            GetClassName(hWnd, className, className.Capacity);
            var title = new StringBuilder(256);
            GetWindowText(hWnd, title, title.Capacity);
            rows.Add(hWnd.ToInt64() + "\t" + pid + "\t" + (IsWindowVisible(hWnd) ? "1" : "0") + "\t" + className + "\t" + title);
            return true;
        }, IntPtr.Zero);
        return rows.ToArray();
    }
}
"@

$infraClasses = @('Tao Thread Event Target', 'IME', 'MSCTFIME UI')
$windows = @()
foreach ($row in [WebviewWindowProbe]::List($pids)) {
  $parts = $row -split "`t", 5
  $windows += [pscustomobject]@{
    handle = [int64]$parts[0]
    processId = [uint32]$parts[1]
    visible = ($parts[2] -eq '1')
    className = $parts[3]
    title = $parts[4]
  }
}

$visibleApp = @($windows | Where-Object { $_.visible -and ($infraClasses -notcontains $_.className) })
$tauriVisible = @($windows | Where-Object { $_.visible -and $_.className -eq 'Tauri Window' }).Count -gt 0
$infraHandles = @($windows | Where-Object { $infraClasses -contains $_.className } | ForEach-Object { $_.handle })
$mainHandles = @()
foreach ($processId in $pids) {
  $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
  if ($null -eq $process) { continue }
  $mainHandles += [int64]$process.MainWindowHandle
}
$mainHandlesAllowed = $true
foreach ($handle in $mainHandles) {
  if ($handle -eq 0) { continue }
  if ($infraHandles -contains $handle) { continue }
  $mainHandlesAllowed = $false
}

[pscustomobject]@{
  ok = $true
  pids = $pids
  windows = $windows
  visibleAppWindowCount = $visibleApp.Count
  tauriWindowVisible = $tauriVisible
  mainWindowHandles = $mainHandles
  mainWindowHandlesAllowed = $mainHandlesAllowed
} | ConvertTo-Json -Depth 6 -Compress
