# mc-loud-proxy - Windows launcher / supervisor
#
# NOTE: encoding. This file is UTF-8 **with BOM** on purpose: Windows PowerShell
# 5.1 decodes a BOM-less .ps1 with the active ANSI code page, so the Chinese UI
# text would turn into mojibake and swallow the following brace ("Missing closing
# }"). The BOM tells it UTF-8. start.cmd and start-hidden.vbs must stay ASCII,
# because cmd.exe and the VBS host do not honour a BOM the same way.
#
# NOTE: Start-Process is NOT used here. PS 5.1 builds an environment dictionary
# when starting a process and throws "An item with the same key has already been
# added: NO_PROXY / no_proxy" when the environment holds duplicate case-variant
# keys (common with Clash / proxy tools). We start via WMI Win32_Process.Create,
# which inherits the environment untouched.
#
# Actions:
#   start (default) | stop | restart | status | doctor | version | logs | open
#
# Env:
#   NODE_EXE   explicit node.exe path
#   LOG_MAX_MB rotate server.log / server.log.err above this size (default 5)

param([string]$Action = "start", [string]$Tail = "")

$ErrorActionPreference = "Stop"
$Dir     = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidFile = Join-Path $Dir ".pid"
$LogFile = Join-Path $Dir "server.log"
$LogErr  = Join-Path $Dir "server.log.err"
$PkgFile = Join-Path $Dir "package.json"
$Cfg     = Join-Path $Dir "config.json"
$Service = "mcloud-ai-proxy"

# ---------- config / helpers ----------
$Port = 8787
if (Test-Path $Cfg) {
    try { $j = Get-Content $Cfg -Raw | ConvertFrom-Json; if ($j.port) { $Port = [int]$j.port } } catch {}
}

$Version = "?"
if (Test-Path $PkgFile) {
    try { $Version = (Get-Content $PkgFile -Raw | ConvertFrom-Json).version } catch {}
}

function Get-Health {
    # Returns parsed /health JSON, or $null. Also proves the listener is *our* service,
    # not some unrelated program that happens to occupy the port.
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 -UseBasicParsing
        if ($r.StatusCode -ne 200) { return $null }
        $j = $r.Content | ConvertFrom-Json
        if ($j.service -ne $Service) { return $null }
        return $j
    } catch { return $null }
}

function Test-Alive { return [bool](Get-Health) }

function Find-Node {
    if ($env:NODE_EXE -and (Test-Path $env:NODE_EXE)) { return $env:NODE_EXE }
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $candidates = @(
        (Join-Path $env:ProgramFiles "nodejs\node.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "nodejs\node.exe"),
        (Join-Path $env:APPDATA "nvm\node.exe")
    )
    foreach ($p in $candidates) { if ($p -and (Test-Path $p)) { return $p } }
    return $null
}

function Get-OurProcs {
    # node.exe processes running server.mjs from THIS directory (not another copy).
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*server.mjs*" -and $_.CommandLine -like "*$Dir*" }
}

function Get-PortOwner {
    try {
        $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($c) { return [int]$c.OwningProcess }
    } catch {}
    return 0
}

function Describe-Proc([int]$procId) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
    if (-not $p) { return "" }
    return "$($p.Name) pid=$procId"
}

function Rotate-Logs {
    $max = 5
    if ($env:LOG_MAX_MB) { try { $max = [double]$env:LOG_MAX_MB } catch {} }
    $limit = $max * 1MB
    foreach ($f in @($LogFile, $LogErr)) {
        if (-not (Test-Path $f)) { continue }
        try {
            if ((Get-Item $f).Length -gt $limit) {
                $old = "$f.1"
                if (Test-Path $old) { Remove-Item $old -Force -ErrorAction SilentlyContinue }
                Move-Item $f $old -Force
                Write-Host "rotated $(Split-Path -Leaf $f) -> $(Split-Path -Leaf $old)"
            }
        } catch {}
    }
}

function Wait-PortFree([int]$ms) {
    $deadline = (Get-Date).AddMilliseconds($ms)
    while ((Get-Date) -lt $deadline) {
        if ((Get-PortOwner) -eq 0) { return $true }
        Start-Sleep -Milliseconds 200
    }
    return ((Get-PortOwner) -eq 0)
}

function Stop-Server {
    $stopped = @()

    # 1) recorded pid, but only if it is still OUR node (a recycled pid must not be killed)
    if (Test-Path $PidFile) {
        $procId = 0
        try { $procId = [int]((Get-Content $PidFile -Raw).Trim()) } catch {}
        if ($procId -gt 0) {
            $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
            if ($p -and $p.CommandLine -and $p.CommandLine -like "*server.mjs*" -and $p.CommandLine -like "*$Dir*") {
                Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
                $stopped += "pid $procId"
            } elseif ($p) {
                Write-Host "pid $procId is now $(Describe-Proc $procId) (not our server) - skipped"
            }
        }
        Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }

    # 2) any other node running our server.mjs
    foreach ($p in Get-OurProcs) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        $stopped += "pid $($p.ProcessId)"
    }

    # 3) whatever still holds the port, if it is our node
    $owner = Get-PortOwner
    if ($owner -gt 0) {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$owner" -ErrorAction SilentlyContinue
        if ($p -and $p.CommandLine -and $p.CommandLine -like "*server.mjs*") {
            Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue
            $stopped += "port pid $owner"
        } else {
            Write-Host "port $Port is held by $(Describe-Proc $owner) - NOT killing it"
        }
    }

    if ($stopped.Count) { Write-Host ("stopped " + ($stopped -join ", ")) }
    else { Write-Host "not running" }
    [void](Wait-PortFree 6000)
}

# ---------- actions ----------
switch ($Action.ToLower()) {
    "stop" { Stop-Server }

    "restart" {
        Stop-Server
        if (-not (Wait-PortFree 6000)) {
            Write-Host "port $Port still busy after stop - aborting restart"
            exit 1
        }
        Start-Sleep -Milliseconds 300
        & $MyInvocation.MyCommand.Path start
        exit $LASTEXITCODE
    }

    "status" {
        $h = Get-Health
        if ($h) {
            # .pid can be missing/stale (e.g. started by another tool); fall back to the
            # actual listener so status never prints a useless "pid=?".
            $known = if (Test-Path $PidFile) { (Get-Content $PidFile -Raw).Trim() } else { "" }
            if (-not $known) { $known = "?" }
            $owner = Get-PortOwner
            Write-Host "running  http://127.0.0.1:$Port  pid=$known listener=$owner  version=$Version"
            Write-Host ("health   models=" + (@($h.models).Count) + " model=" + $h.model + " tokenExpires=" + $h.tokenExpiresAt)
        } else {
            $owner = Get-PortOwner
            if ($owner -gt 0) {
                Write-Host "not responding on $Port, but port is held by $(Describe-Proc $owner)"
            } else {
                Write-Host "not running"
            }
        }
    }

    "version" {
        Write-Host "local  $Version  ($Dir)"
        # Two ways to ask GitHub for the newest release:
        #   1) the /releases/latest redirect -> final URL carries the tag, no API quota,
        #      no auth. This is the primary path: anonymous api.github.com is rate
        #      limited per IP (60/h) and on this machine it is usually already spent.
        #   2) the REST API, only as a fallback and only with a token when available.
        # curl.exe is preferred over Invoke-WebRequest because it honours the proxy
        # settings this machine needs to reach github.com.
        $latestTag = ""
        $latestUrl = ""
        $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
        if ($curl) {
            try {
                $u = & $curl.Source -s -o NUL -w "%{redirect_url}" --max-time 10 `
                    "https://github.com/lzp665/mc-loud-proxy/releases/latest" 2>$null
                if ($u -match '/tag/([^/\s]+)$') { $latestTag = $Matches[1]; $latestUrl = $u }
            } catch {}
            if (-not $latestTag -and $env:GITHUB_TOKEN) {
                try {
                    $raw = & $curl.Source -s --max-time 10 -H "Authorization: Bearer $env:GITHUB_TOKEN" `
                        -H "Accept: application/vnd.github+json" `
                        "https://api.github.com/repos/lzp665/mc-loud-proxy/releases/latest" 2>$null
                    $j = $raw | ConvertFrom-Json
                    if ($j.tag_name) { $latestTag = $j.tag_name; $latestUrl = $j.html_url }
                } catch {}
            }
        }
        if ($latestTag) {
            $state = if ($latestTag -eq "v$Version") { "up to date" } else { "update available" }
            Write-Host "latest $latestTag  [$state]"
            if ($latestUrl) { Write-Host "       $latestUrl" }
        } else {
            Write-Host "latest (check failed: no network/proxy for github.com)"
        }
    }

    "running" {
        # exit 0 = healthy, 1 = not running. Used by start.cmd to decide whether to
        # launch the attached (console-bound) server.
        if (Test-Alive) { exit 0 } else { exit 1 }
    }

    "wait" {
        # Poll until /health answers, then record the pid. Argument: seconds (default 40).
        $secs = 40
        if ($Tail) { try { $secs = [int]$Tail } catch {} }
        $deadline = (Get-Date).AddSeconds($secs)
        while ((Get-Date) -lt $deadline) {
            if (Test-Alive) {
                $p = Get-OurProcs | Select-Object -First 1
                if ($p) { $p.ProcessId | Out-File -FilePath $PidFile -Encoding ascii -NoNewline }
                exit 0
            }
            Start-Sleep -Milliseconds 400
        }
        exit 1
    }

    "info" {
        # Display only (start.cmd decides whether to launch first). Stays on screen
        # until a key is pressed; the server keeps running either way.
        $h = Get-Health
        $cfgJson = $null
        if (Test-Path $Cfg) { try { $cfgJson = Get-Content $Cfg -Raw | ConvertFrom-Json } catch {} }
        $key = ""
        if ($cfgJson -and $cfgJson.apiKey) { $key = [string]$cfgJson.apiKey }

        # LAN addresses: skip loopback / link-local; put private ranges first.
        $ips = @()
        try {
            $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
                Where-Object {
                    $_.IPAddress -notlike "127.*" -and
                    $_.IPAddress -notlike "169.254.*" -and
                    # 198.18.0.0/15 is Clash/TUN "benchmark" space - not a real LAN address
                    $_.IPAddress -notlike "198.18.*" -and
                    $_.IPAddress -notlike "198.19.*"
                } |
                Select-Object -ExpandProperty IPAddress -Unique
        } catch {}
        if (-not $ips -or $ips.Count -eq 0) {
            try {
                $ips = [System.Net.Dns]::GetHostAddresses($env:COMPUTERNAME) |
                    Where-Object { $_.AddressFamily -eq "InterNetwork" } |
                    ForEach-Object { $_.IPAddressToString } | Select-Object -Unique
            } catch {}
        }
        $private = @($ips | Where-Object { $_ -match "^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)" })
        $others  = @($ips | Where-Object { $private -notcontains $_ })
        $lanList = @($private + $others)

        $line = "=" * 62
        Write-Host ""
        Write-Host $line
        Write-Host ("  mc-loud-proxy  v{0}" -f $Version)
        Write-Host $line
        if ($h) {
            $pidTxt = if (Test-Path $PidFile) { (Get-Content $PidFile -Raw).Trim() } else { "?" }
            Write-Host ("  状态        : 运行中 (pid {0})" -f $pidTxt)
            Write-Host ("  本机 API    : http://127.0.0.1:{0}/v1" -f $Port)
            if ($lanList.Count) {
                Write-Host ("  局域网 API  : http://{0}:{1}/v1" -f $lanList[0], $Port)
                for ($i = 1; $i -lt $lanList.Count; $i++) {
                    $mark = if ($private -contains $lanList[$i]) { "" } else { "  (可能为虚拟网卡)" }
                    Write-Host ("                http://{0}:{1}/v1{2}" -f $lanList[$i], $Port, $mark)
                }
            } else {
                Write-Host "  局域网 API  : (no LAN address found)"
            }
            if ($key) { Write-Host ("  API Key     : {0}" -f $key) }
            else { Write-Host "  API Key     : (config.json 里没有 apiKey，等于不校验)" }
            # 管理口令：跨机改设置/推令牌要带这个头，直接打出来省得去翻 config.json
            $adm = if ($cfgJson -and $cfgJson.adminToken) { [string]$cfgJson.adminToken } else { "" }
            if ($adm) { Write-Host ("  管理令牌    : {0}   （请求头 x-admin-token）" -f $adm) }
            else { Write-Host "  管理令牌    : 未设置（管理面仅本机可用；设置页可添加）" }
            Write-Host ("  设置页面    : http://127.0.0.1:{0}/setup" -f $Port)
            if ($lanList.Count) {
                Write-Host ("  局域网设置  : http://{0}:{1}/setup   (手机同网段可直接打开)" -f $lanList[0], $Port)
            }
            Write-Host ("  当前模型    : {0}  (共 {1} 个)" -f $h.model, (@($h.models).Count))
            Write-Host ("  令牌到期    : {0}" -f $h.tokenExpiresAt)
        } else {
            Write-Host ("  状态        : 未运行（端口 {0} 上没有 mcloud-ai-proxy）" -f $Port)
            Write-Host "  启动失败     : 看 start.log / server.log.err，或运行 start.cmd doctor"
        }
        Write-Host ("  日志        : server.log, server.log.err  (start.cmd logs 40)")
        Write-Host $line
        Write-Host ""
    }

    "logs" {
        $n = 40
        if ($Tail) { try { $n = [int]$Tail } catch {} }
        if (Test-Path $LogErr) { Write-Host "--- server.log.err (last $n) ---"; Get-Content $LogErr -Tail $n -Encoding UTF8 }
        if (Test-Path $LogFile) { Write-Host "--- server.log (last $n) ---"; Get-Content $LogFile -Tail $n -Encoding UTF8 }
    }

    "open" {
        Start-Process "http://127.0.0.1:$Port/setup"
        Write-Host "opened http://127.0.0.1:$Port/setup"
    }

    "doctor" {
        Write-Host "=== mc-loud-proxy doctor ==="
        Write-Host "dir      : $Dir"
        Write-Host "version  : $Version"
        Write-Host "port     : $Port (from config.json)"
        $node = Find-Node
        if ($node) {
            Write-Host "node     : $node"
            try { Write-Host "node ver : $((& $node -v) 2>$null)" } catch {}
        } else {
            Write-Host "node     : NOT FOUND (install Node.js 18+ or set NODE_EXE)"
        }
        foreach ($f in @("server.mjs", "config.json", "package.json")) {
            $p = Join-Path $Dir $f
            if (Test-Path $p) { Write-Host ("file     : {0} OK ({1} B)" -f $f, (Get-Item $p).Length) }
            else { Write-Host ("file     : {0} MISSING" -f $f) }
        }
        $owner = Get-PortOwner
        if ($owner -gt 0) { Write-Host "port     : held by $(Describe-Proc $owner)" }
        else { Write-Host "port     : free" }
        $h = Get-Health
        if ($h) {
            Write-Host "health   : ok  model=$($h.model)  models=$(@($h.models).Count)"
            Write-Host "token    : expires $($h.tokenExpiresAt)"
            Write-Host "auth     : apiKeyConfigured=$($h.apiKeyConfigured) authorizationConfigured=$($h.authorizationConfigured)"
        } else {
            Write-Host "health   : no valid /health (service name mismatch or not running)"
        }
        if (Test-Path $LogErr) {
            $errLen = (Get-Item $LogErr).Length
            if ($errLen -gt 0) { Write-Host "--- last server.log.err ---"; Get-Content $LogErr -Tail 15 -Encoding UTF8 }
            else { Write-Host "stderr   : empty" }
        }
    }

    default {
        $existing = Get-Health
        if ($existing) {
            Write-Host "already running http://127.0.0.1:$Port  pid=$(if (Test-Path $PidFile) { (Get-Content $PidFile -Raw).Trim() } else { '?' })"
            exit 0
        }
        # Port busy but no valid health -> someone else owns it, or our server is wedged.
        $owner = Get-PortOwner
        if ($owner -gt 0) {
            $desc = Describe-Proc $owner
            if ($desc -like "node.exe*") {
                Write-Host "port $Port held by $desc that is not answering /health - run: start.cmd restart"
            } else {
                Write-Host "port $Port already used by $desc - free it first"
            }
            exit 1
        }

        $node = Find-Node
        if (-not $node) {
            Write-Host "node not found. Install Node.js 18+ (https://nodejs.org/) or set NODE_EXE."
            exit 1
        }

        Rotate-Logs
        try {
            Add-Content -Path $LogFile -Value ("`r`n===== start {0}  version={1}  node={2} =====" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Version, $node)
        } catch {}

        # WMI spawn: fully detached, keeps the environment as-is (see header note).
        # Absolute script path on purpose: Get-OurProcs identifies our node by looking
        # for the project directory on the command line. With a relative "server.mjs"
        # the command line holds no directory (CurrentDirectory is separate), so the
        # launcher wrongly concluded "failed to start" while node was already serving.
        $script = Join-Path $Dir "server.mjs"
        $cmdline = 'cmd.exe /c ""' + $node + '" "' + $script + '" >> "' + $LogFile + '" 2>> "' + $LogErr + '""'
        $created = $null
        try {
            $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create `
                -Arguments @{ CommandLine = $cmdline; CurrentDirectory = $Dir }
        } catch {
            Write-Host "failed to spawn node: $($_.Exception.Message)"
            exit 1
        }
        if (-not $created -or $created.ReturnValue -ne 0) {
            $rv = if ($created) { $created.ReturnValue } else { "?" }
            Write-Host "failed to spawn node (WMI return $rv)"
            exit 1
        }
        $wrapperPid = $created.ProcessId

        # The recorded pid must be node.exe (not the cmd.exe wrapper), otherwise
        # stop would orphan the real server.
        $nodePid = $null
        for ($i = 0; $i -lt 60; $i++) {
            Start-Sleep -Milliseconds 250
            $child = Get-OurProcs | Select-Object -First 1
            if ($child) { $nodePid = $child.ProcessId; break }
        }
        if (-not $nodePid) {
            Write-Host "failed to start node (wrapper pid $wrapperPid exited)"
            if (Test-Path $LogErr) { Get-Content $LogErr -Tail 20 -Encoding UTF8 }
            exit 1
        }
        $nodePid | Out-File -FilePath $PidFile -Encoding ascii -NoNewline

        for ($i = 0; $i -lt 60; $i++) {
            if (Test-Alive) { break }
            Start-Sleep -Milliseconds 500
        }
        if (Test-Alive) {
            Write-Host "started http://127.0.0.1:$Port  pid=$nodePid  version=$Version"
            Write-Host "OpenAI compatible base: http://127.0.0.1:$Port/v1"
            Write-Host "Token setup page:       http://127.0.0.1:$Port/setup"
        } else {
            Write-Host "start failed (pid $nodePid), last log lines:"
            if (Test-Path $LogFile) { Get-Content $LogFile -Tail 20 -Encoding UTF8 }
            if (Test-Path $LogErr) { Get-Content $LogErr -Tail 20 -Encoding UTF8 }
            exit 1
        }
    }
}
