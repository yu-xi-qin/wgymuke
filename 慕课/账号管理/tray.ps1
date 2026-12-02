# 刷课管理器 · 托盘守护
# 作用：把 server.js 以隐藏窗口方式挂在后台，并在系统托盘显示图标。
# 双击托盘图标打开页面；右键菜单可启停刷课程序。
# 关闭这个脚本不会影响刷课（刷课进程由它独立启动）。

param([switch]$StartMooc, [switch]$OpenPage)

$ErrorActionPreference = 'SilentlyContinue'

$root    = Split-Path -Parent $MyInvocation.MyCommand.Path   # 账号管理目录
$moocDir = Join-Path (Split-Path -Parent $root) '刷课程序'    # 原版刷课程序目录
$moocExe = Join-Path $moocDir 'aoaostar_mooc.exe'
$logDir  = Join-Path $root 'logs'
$port    = 10087
$moocPort = 10086
$pageUrl = "http://127.0.0.1:$port/"
$moocUrl = "http://127.0.0.1:$moocPort/"

if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$outLog = Join-Path $logDir 'manager.out.log'
$errLog = Join-Path $logDir 'manager.err.log'

# 管理页面用 Edge 应用模式打开：独立窗口 + 独立配置，停止助手时可可靠关闭
$edgeProfile = Join-Path $env:LOCALAPPDATA 'MoocManagerPage'

[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms')
[void][System.Reflection.Assembly]::LoadWithPartialName('System.Drawing')

# ---------------------------------------------------------------- 管理页面窗口
function Find-Edge {
  $paths = @()
  if (${env:ProgramFiles(x86)}) { $paths += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
  if ($env:ProgramFiles) { $paths += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
  if ($env:LOCALAPPDATA) { $paths += (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe') }
  foreach ($p in $paths) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

function Get-ManagerPageProcess {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($edgeProfile) }
}

function Open-ManagerPage {
  $edge = Find-Edge
  if (-not $edge) { Start-Process $pageUrl; return }
  $ids = @(Get-ManagerPageProcess | Select-Object -ExpandProperty ProcessId)
  if ($ids.Count) {
    $win = Get-Process -Id $ids -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 }
    if ($win) { return }   # 页面窗口已经开着，不重复打开
  }
  $edgeArgs = @(
    "--app=$pageUrl",
    "--user-data-dir=`"$edgeProfile`"",
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1500,1000'
  )
  try { Start-Process -FilePath $edge -ArgumentList $edgeArgs }
  catch { Start-Process $pageUrl }
}

function Close-ManagerPage {
  Get-ManagerPageProcess | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
}

# ---------------------------------------------------------------- 单实例
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\MoocTrayIcon', [ref]$created)
if (-not $created) {
  # 已有实例在跑，直接把页面打开，避免出现两个托盘图标
  Open-ManagerPage
  exit
}

# ---------------------------------------------------------------- 工具
function Find-Node {
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }

  $paths = @()
  if ($env:ProgramFiles) { $paths += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
  if (${env:ProgramFiles(x86)}) { $paths += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
  if ($env:LOCALAPPDATA) { $paths += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
  foreach ($p in $paths) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

function Test-Port {
  param([int]$p)
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect('127.0.0.1', $p, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(400)
    $connected = $client.Connected
    $client.Close()
    if ($ok) { return $connected }
    return $false
  } catch { return $false }
}

function Start-Manager {
  if (Test-Port $port) { return $true }
  $node = Find-Node
  if (-not $node) { return $false }

  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $node
    $psi.Arguments = '"' + (Join-Path $root 'server.js') + '"'
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    $script:nodeProc = $p
  } catch { return $false }

  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-Port $port) { return $true }
  }
  return $false
}

function Stop-Manager {
  if ($script:nodeProc -and -not $script:nodeProc.HasExited) {
    Stop-Process -Id $script:nodeProc.Id -Force -ErrorAction SilentlyContinue
  }
  $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conn) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }
}

function Start-MoocProcess {
  if (Test-Port $moocPort) { return $true }
  if (-not (Test-Path $moocExe)) { return $false }
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $moocExe
    $psi.WorkingDirectory = $moocDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    return $true
  } catch { return $false }
}

function Start-Mooc {
  if (Test-Port $moocPort) { return $true }
  if (-not (Start-MoocProcess)) { return $false }

  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-Port $moocPort) { return $true }
  }
  return $false
}

function Stop-Mooc {
  $procs = Get-Process -Name 'aoaostar_mooc' -ErrorAction SilentlyContinue
  foreach ($p in $procs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
}

/**
 * 判断刷课是否已"全部完成"：日志里最后一条「所有任务都已全部完成」
 * 出现在最后一条「提交学时成功」之后，说明是正常收尾退出。
 * 这种情况绝不能再把程序拉起来，否则会陷入 15 秒一次的无限重启。
 */
function Test-AllTasksDone {
  try {
    $logPath = Join-Path $moocDir 'logs\aoaostar.log'
    if (-not (Test-Path $logPath)) { return $false }
    $fi = Get-Item $logPath
    $len = [Math]::Min(65536, [int]$fi.Length)
    if ($len -le 0) { return $false }
    $fs = [System.IO.File]::Open($logPath, 'Open', 'Read', 'ReadWrite')
    $buf = New-Object byte[] $len
    [void]$fs.Seek(-$len, 'End')
    [void]$fs.Read($buf, 0, $len)
    $fs.Close()
    $text = [System.Text.Encoding]::UTF8.GetString($buf)
    $iDone = $text.LastIndexOf('所有任务都已全部完成')
    if ($iDone -lt 0) { return $false }
    $iSubmit = $text.LastIndexOf('提交学时成功')
    return ($iDone -gt $iSubmit)
  } catch {
    return $false
  }
}

function Show-Balloon {
  param([string]$title, [string]$text, [string]$icon)
  if (-not $icon) { $icon = 'Info' }
  $ni.BalloonTipTitle = $title
  $ni.BalloonTipText = $text
  $ni.BalloonTipIcon = $icon
  $ni.ShowBalloonTip(4000)
}

# ---------------------------------------------------------------- 托盘图标
$ni = New-Object System.Windows.Forms.NotifyIcon

$icon = $null
if (Test-Path $moocExe) {
  try { $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($moocExe) } catch { $icon = $null }
}
if ($icon) { $ni.Icon = $icon } else { $ni.Icon = [System.Drawing.SystemIcons]::Application }

$ni.Text = '刷课管理器'
$ni.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.ShowImageMargin = $false
$menu.Font = New-Object -TypeName System.Drawing.Font -ArgumentList 'Microsoft YaHei UI', 9

function Add-MenuItem {
  param($parent, [string]$text, $handler, [bool]$bold)
  $mi = New-Object System.Windows.Forms.ToolStripMenuItem
  $mi.Text = $text
  if ($bold) {
    $mi.Font = New-Object -TypeName System.Drawing.Font -ArgumentList $mi.Font, ([System.Drawing.FontStyle]::Bold)
  }
  if ($handler) { $mi.Add_Click($handler) }
  [void]$parent.Items.Add($mi)
  return $mi
}

$miOpen = Add-MenuItem $menu '打开管理页面' { Open-ManagerPage } $true
$null  = Add-MenuItem $menu '打开刷课状态页' { Start-Process $moocUrl } $false
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$null = Add-MenuItem $menu '启动刷课程序' {
  $script:moocWant = $true
  if (Test-Port $moocPort) { Show-Balloon '刷课程序' '已经在运行了' 'Info'; return }
  if (Start-Mooc) { Show-Balloon '刷课程序' '已启动，正在后台运行' 'Info' }
  else { Show-Balloon '刷课程序' '启动失败，请检查是否被占用或缺失' 'Error' }
} $false

$null = Add-MenuItem $menu '停止刷课程序' {
  $script:moocWant = $false
  Stop-Mooc
  Start-Sleep -Milliseconds 800
  if (Test-Port $moocPort) { Show-Balloon '刷课程序' '停止失败' 'Error' }
  else { Show-Balloon '刷课程序' '已停止' 'Info' }
} $false

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$null = Add-MenuItem $menu '重启管理服务' {
  Stop-Manager
  Start-Sleep -Milliseconds 600
  if (Start-Manager) { Show-Balloon '刷课管理器' '服务已重启' 'Info' }
  else { Show-Balloon '刷课管理器' '重启失败' 'Error' }
} $false

$null = Add-MenuItem $menu '退出（刷课继续跑）' {
  Close-ManagerPage
  Stop-Manager
  $ni.Visible = $false
  $ni.Dispose()
  $script:running = $false
} $false

$null = Add-MenuItem $menu '完全退出（连刷课一起停）' {
  Close-ManagerPage
  Stop-Manager
  Stop-Mooc
  $ni.Visible = $false
  $ni.Dispose()
  $script:running = $false
} $false

$miOpen.DefaultItem = $true
$ni.ContextMenuStrip = $menu
$ni.Add_MouseDoubleClick({ Open-ManagerPage })

# ---------------------------------------------------------------- 启动
$script:running = $true
$script:nodeProc = $null
$script:lastHeal = Get-Date
$script:moocDown = $null   # 刷课程序开始失联的时刻，用于宽限期判断

$okNode = Start-Manager
if ($okNode) { $ni.Text = '刷课管理器 · 运行中' } else { $ni.Text = '刷课管理器 · 启动失败' }

# 管理页先打开，不等刷课程序；刷课启动慢时不拖住页面
if ($OpenPage -and $okNode) { Open-ManagerPage }

# 指定 -StartMooc 时只把刷课进程拉起来，等待和守护交给主循环
$moocLaunched = $false
if ($StartMooc -and -not (Test-Port $moocPort)) {
  $moocLaunched = Start-MoocProcess
}

$moocAlive = Test-Port $moocPort
# moocWant 表示"用户希望刷课在跑"，用于区分正常状态和意外退出
$script:moocWant = $moocAlive -or $moocLaunched
$tipText = '管理服务已就绪'
if ($okNode) {
  if ($moocAlive) { $tipText = "管理服务已就绪，刷课程序正在运行`n点击图标打开页面" }
  elseif ($moocLaunched) { $tipText = "管理服务已就绪，刷课程序正在启动`n点击图标打开页面" }
  else { $tipText = "管理服务已就绪（刷课程序未启动）`n右键可启动刷课" }
}
Show-Balloon '刷课管理器' $tipText 'Info'

# ---------------------------------------------------------------- 主循环
while ($script:running) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 150

  # 每 5 秒刷新一次状态与自愈
  if (((Get-Date) - $script:lastHeal).TotalSeconds -ge 5) {
    $script:lastHeal = Get-Date
    $nodeOk = Test-Port $port
    if (-not $nodeOk) {
      # 服务意外退出时尝试拉起来（30 秒内只试一次）
      $nodeOk = Start-Manager
      if (-not $nodeOk) { $ni.Text = '刷课管理器 · 服务异常' }
    }

    # 刷课程序自动守护：正常跑完的不再拉起，意外退出的才恢复
    $moocNow = Test-Port $moocPort
    if ($moocNow) {
      $script:moocDown = $null
      $script:moocWant = $true          # 程序在跑说明用户需要它，自动重新接管
    } elseif ($script:moocWant) {
      if ($null -eq $script:moocDown) {
        $script:moocDown = Get-Date
      } elseif (((Get-Date) - $script:moocDown).TotalSeconds -ge 12) {
        # 留 12 秒宽限：管理助手保存配置后会做"停止→启动"的受控重启，
        # 这里不要和它抢，否则两边同时拉起会撞端口。
        if (Test-AllTasksDone) {
          # 全部刷完、程序正常收尾退出 —— 停止守护，避免无限重启
          $script:moocWant = $false
          $script:moocDown = $null
          Show-Balloon '刷课程序' '所有任务已全部完成，已停止守护' 'Info'
        } else {
          if (Start-Mooc) { Show-Balloon '刷课程序' '检测到退出，已自动恢复' 'Info' }
          $script:moocDown = Get-Date
        }
      }
    }

    if ($nodeOk) {
      if (Test-Port $moocPort) { $ni.Text = '刷课管理器 · 刷课中' }
      elseif (Test-AllTasksDone) { $ni.Text = '刷课管理器 · 已全部完成' }
      else { $ni.Text = '刷课管理器 · 待启动' }
    }
  }
}

# 收尾
if ($mutex) { try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {} }
exit
