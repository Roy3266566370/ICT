<#
.SYNOPSIS
    万象 WANXIANG —— 本地代码一键增量同步并部署到华为云 Flexus L 主机。

.DESCRIPTION
    1. 仅上传改动所需代码与产物，绝不覆盖云端 `/opt/xiangsheng/.env`、`backend/data/` 与服务端定制 Dockerfile；
    2. 前端构建固定在本地电脑执行（避免 2C4G 云主机 Node 编译内存不足），仅上传编译后的 `frontend/dist` 与离线运行时；
    3. 自动重建并重启对应 Docker 容器，等待健康检查通过，最后自动请求公网首页与 `/api/v1/health/cloud` 做连通性验收。

.EXAMPLE
    # 前后端全量同步部署
    .\deploy-flexus.ps1

    # 仅同步后端代码并重建 backend（未改 requirements.txt 时约 20~30 秒）
    .\deploy-flexus.ps1 -BackendOnly

    # 仅本地构建前端并同步重建 frontend（约 30 秒）
    .\deploy-flexus.ps1 -FrontendOnly

    # 仅预览将打包的文件清单，不上传不重启
    .\deploy-flexus.ps1 -DryRun
#>
[CmdletBinding()]
param(
    [switch]$BackendOnly,
    [switch]$FrontendOnly,
    [switch]$SkipLocalFrontendBuild,
    [switch]$DryRun,
    [string]$ServerHost = "",
    [string]$ServerUser = "root",
    [string]$RemoteDir = "/opt/xiangsheng",
    [string]$SshKey = (Join-Path $env:USERPROFILE ".ssh\id_ed25519_xiangsheng_flexus"),
    [int]$PublicPort = 8080
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = $PSScriptRoot
$LocalDeployEnv = Join-Path $RepoRoot ".deploy.local.env"
if (Test-Path $LocalDeployEnv) {
    foreach ($line in Get-Content $LocalDeployEnv -Encoding UTF8) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#") -or -not $trimmed.Contains("=")) { continue }
        $parts = $trimmed.Split("=", 2)
        $k = $parts[0].Trim()
        $v = $parts[1].Trim()
        if ($k -eq "FLEXUS_HOST" -and -not $ServerHost) { $ServerHost = $v }
        elseif ($k -eq "FLEXUS_USER" -and $ServerUser -eq "root" -and $v) { $ServerUser = $v }
        elseif ($k -eq "FLEXUS_REMOTE_DIR" -and $RemoteDir -eq "/opt/xiangsheng" -and $v) { $RemoteDir = $v }
        elseif ($k -eq "FLEXUS_SSH_KEY" -and $v) { $SshKey = $v }
        elseif ($k -eq "FLEXUS_PUBLIC_PORT" -and $v) { $PublicPort = [int]$v }
    }
}
if (-not $ServerHost -and $env:FLEXUS_HOST) { $ServerHost = $env:FLEXUS_HOST }
if (-not $ServerHost) {
    throw "未指定目标主机：请传入 -ServerHost <IP>，或在本地未入库的 .deploy.local.env 中配置 FLEXUS_HOST=<IP>。"
}

if ($BackendOnly -and $FrontendOnly) {
    throw "不能同时指定 -BackendOnly 与 -FrontendOnly；如需全量更新请不带这两个参数。"
}

$SyncBackend = -not $FrontendOnly
$SyncFrontend = -not $BackendOnly

if (-not (Test-Path $SshKey)) {
    throw "未找到 SSH 私钥：$SshKey"
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  万象 WANXIANG -> 华为云 Flexus L 一键增量发布" -ForegroundColor Cyan
Write-Host "  目标主机: ${ServerUser}@${ServerHost}:${RemoteDir}" -ForegroundColor Gray
Write-Host "  发布范围: Backend=$SyncBackend | Frontend=$SyncFrontend | DryRun=$DryRun" -ForegroundColor Gray
Write-Host "============================================================" -ForegroundColor Cyan

# 1. 如需同步前端，先在本机完成生产构建（含离线单文件运行时）
if ($SyncFrontend -and -not $SkipLocalFrontendBuild) {
    Write-Host "`n[1/4] 本地构建前端产物与离线运行时 (npm run build)..." -ForegroundColor Yellow
    if ($DryRun) {
        Write-Host "  [DryRun] 跳过执行 npm run build（正式发布前会自动清空旧 frontend/dist 防止历史哈希产物堆积）" -ForegroundColor DarkGray
    } else {
        $DistDir = Join-Path $RepoRoot "frontend\dist"
        if (Test-Path $DistDir) {
            Remove-Item -Path $DistDir -Recurse -Force
        }
        Push-Location (Join-Path $RepoRoot "frontend")
        try {
            npm run build
            if ($LASTEXITCODE -ne 0) {
                throw "前端本地构建失败（exit=$LASTEXITCODE），已中止发布。"
            }
        } finally {
            Pop-Location
        }
    }
} else {
    Write-Host "`n[1/4] 跳过本地前端构建。" -ForegroundColor DarkGray
}

# 2. 打包待同步文件并通过 SSH 流式解压到远端
$Services = @()
if ($SyncBackend) { $Services += "backend" }
if ($SyncFrontend) { $Services += "frontend" }
$ServiceArg = $Services -join " "

Write-Host "`n[2/4] 打包增量代码（自动排除 .env / backend/data / node_modules / __pycache__）..." -ForegroundColor Yellow

$PackScript = @'
import io, os, pathlib, subprocess, sys, tarfile

repo = pathlib.Path(sys.argv[1])
sync_backend = sys.argv[2] == "1"
sync_frontend = sys.argv[3] == "1"
dry_run = sys.argv[4] == "1"
ssh_key = sys.argv[5]
ssh_target = sys.argv[6]
remote_dir = sys.argv[7]
service_arg = sys.argv[8]

EXCLUDED_DIRS = {"__pycache__", ".pytest_cache", "node_modules", ".git", ".venv", "venv", "data"}
EXCLUDED_FILES = {".env", ".DS_Store", "Thumbs.db"}
EXCLUDED_SUFFIXES = {".pyc", ".pyo", ".tmp", ".log"}

def collect_dir(rel_dir: str, out: list[pathlib.Path]) -> None:
    base = repo / rel_dir
    if not base.exists():
        return
    for root, dirs, files in os.walk(base):
        dirs[:] = [d for d in dirs if d not in EXCLUDED_DIRS]
        for f in files:
            if f in EXCLUDED_FILES or any(f.endswith(s) for s in EXCLUDED_SUFFIXES):
                continue
            out.append(pathlib.Path(root) / f)

files: list[pathlib.Path] = []
if sync_backend:
    collect_dir("backend/app", files)
    collect_dir("backend/alembic", files)
    collect_dir("contracts", files)
    for rel in (
        "backend/alembic.ini",
        "backend/requirements.txt",
        "deploy/docker-compose.yml",
        "deploy/nginx.conf",
    ):
        p = repo / rel
        if p.exists():
            files.append(p)

if sync_frontend:
    collect_dir("frontend/dist", files)
    collect_dir("backend/app/static/offline", files)
    nginx_conf = repo / "deploy/nginx.conf"
    if nginx_conf.exists():
        files.append(nginx_conf)

# 去重并按相对路径排序
unique = sorted({p.resolve() for p in files}, key=lambda p: p.relative_to(repo.resolve()).as_posix())
if not unique:
    print("未找到任何待同步文件，请确认 frontend/dist 是否已构建。", file=sys.stderr)
    raise SystemExit(1)

buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode="w:gz") as tf:
    for p in unique:
        rel = p.relative_to(repo.resolve()).as_posix()
        data = p.read_bytes()
        info = tarfile.TarInfo(name=rel)
        info.size = len(data)
        info.mode = 0o644
        tf.addfile(info, io.BytesIO(data))

payload = buf.getvalue()
print(f"  已打包 {len(unique)} 个文件，压缩体积 {len(payload) / 1024:.1f} KB")
if dry_run:
    for p in unique[:30]:
        print("   -", p.relative_to(repo.resolve()).as_posix())
    if len(unique) > 30:
        print(f"   ... 其余 {len(unique) - 30} 个文件已省略")
    raise SystemExit(0)

clean_frontend_cmd = f"rm -rf {remote_dir}/frontend/dist && " if sync_frontend else ""
remote_cmd = (
    f"set -e; {clean_frontend_cmd}tar -xzf - -C {remote_dir}"
    f" && cd {remote_dir}"
    f" && docker compose --env-file .env -f deploy/docker-compose.yml up -d --build --wait {service_arg}"
    f" && docker compose --env-file .env -f deploy/docker-compose.yml ps"
)

print(f"\n[3/4] 上传并重建云端容器 ({service_arg})...")
res = subprocess.run(
    [
        "ssh",
        "-i", ssh_key,
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=10",
        ssh_target,
        remote_cmd,
    ],
    input=payload,
)
raise SystemExit(res.returncode)
'@

$TempPy = Join-Path $env:TEMP ("wanxiang_deploy_" + [guid]::NewGuid().ToString("N") + ".py")
try {
    Set-Content -Path $TempPy -Value $PackScript -Encoding UTF8
    & py -3.11 $TempPy `
        $RepoRoot `
        $(if ($SyncBackend) { "1" } else { "0" }) `
        $(if ($SyncFrontend) { "1" } else { "0" }) `
        $(if ($DryRun) { "1" } else { "0" }) `
        $SshKey `
        "${ServerUser}@${ServerHost}" `
        $RemoteDir `
        $ServiceArg
    if ($LASTEXITCODE -ne 0) {
        throw "远端上传或容器重建失败（exit=$LASTEXITCODE）。"
    }
} finally {
    Remove-Item -Path $TempPy -Force -ErrorAction SilentlyContinue
}

if ($DryRun) {
    Write-Host "`n[DryRun] 预览完成，未对云主机做任何修改。" -ForegroundColor Green
    exit 0
}

# 4. 自动公网探活验收
Write-Host "`n[4/4] 执行公网探活验收..." -ForegroundColor Yellow
$BaseUrl = "http://${ServerHost}:${PublicPort}"
$HomeResp = Invoke-WebRequest -Uri "$BaseUrl/" -TimeoutSec 10 -UseBasicParsing
$CloudResp = Invoke-WebRequest -Uri "$BaseUrl/api/v1/health/cloud" -TimeoutSec 10 -UseBasicParsing
$CloudData = ($CloudResp.Content | ConvertFrom-Json).data

Write-Host "  [OK] 首页 $BaseUrl/ -> HTTP $($HomeResp.StatusCode)" -ForegroundColor Green
Write-Host "  [OK] DCS Redis connected=$($CloudData.dcs_redis.connected) latency=$($CloudData.dcs_redis.latency_ms)ms" -ForegroundColor Green
Write-Host "  [OK] OBS connected=$($CloudData.obs.connected) bucket=$($CloudData.obs.bucket) latency=$($CloudData.obs.latency_ms)ms" -ForegroundColor Green
Write-Host "  [OK] MaaS LLM available=$($CloudData.maas_llm.available) model=$($CloudData.maas_llm.model)" -ForegroundColor Green
Write-Host "`n发布完成！" -ForegroundColor Cyan
