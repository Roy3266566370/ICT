<#
.SYNOPSIS
    万象 WANXIANG —— 本地代码一键增量同步并部署到华为云 Flexus L 主机。

.DESCRIPTION
    1. 仅上传改动所需代码与产物，保留云端 .env、持久化数据及定制 Dockerfile。后端发布使用由定制 Dockerfile 派生的 Node 沙箱镜像定义；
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
import io, os, pathlib, shlex, subprocess, sys, tarfile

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

if dry_run:
    print(f"  待同步 {len(unique)} 个文件")
    for p in unique[:30]:
        print("   -", p.relative_to(repo.resolve()).as_posix())
    if len(unique) > 30:
        print(f"   ... 其余 {len(unique) - 30} 个文件已省略")
    raise SystemExit(0)

buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode="w:gz") as tf:
    for p in unique:
        rel = p.relative_to(repo.resolve()).as_posix()
        data = p.read_bytes()
        info = tarfile.TarInfo(name=rel)
        info.size = len(data)
        info.mode = 0o644
        # 保留真实 mtime，避免相同字节数的 index.html 因 mtime=0 被 BuildKit 增量缓存误判为未修改
        info.mtime = int(p.stat().st_mtime)
        tf.addfile(info, io.BytesIO(data))

payload = buf.getvalue()
print(f"  已打包 {len(unique)} 个文件，压缩体积 {len(payload) / 1024:.1f} KB")

clean_frontend_cmd = f"rm -rf {remote_dir}/frontend/dist && " if sync_frontend else ""
compose = "docker compose --env-file .env -f deploy/docker-compose.yml"
prepare_backend = ""
if sync_backend:
    # Derive a companion from the production Dockerfile and preserve its custom instructions.
    node_stage = r"""awk '
        NR==FNR {if (toupper($1)=="FROM") last=FNR; next}
        {print}
        FNR==last {
            print "COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node"
            print "RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 && rm -rf /var/lib/apt/lists/* && node --permission -e \"process.exit(0)\""
        }
        END {if (!last) exit 1}
    ' deploy/Dockerfile.backend deploy/Dockerfile.backend"""
    has_node = "grep -q 'COPY .* /usr/local/bin/node' deploy/Dockerfile.backend"
    has_contracts = "grep -q '^COPY contracts/ /contracts/' deploy/Dockerfile.backend"
    has_soffice = "grep -q 'libreoffice-impress' deploy/Dockerfile.backend"
    has_libgl = "grep -qw 'libgl1' deploy/Dockerfile.backend"
    derived = "deploy/Dockerfile.backend.pagelab"
    # Flexus can reuse the verified official Linux binary when Docker Hub is unreachable.
    node_asset = "deploy/ict-node-v22.23.5-linux-x64"
    node_sha256 = "2f822d544601dfff107f57d945b649d15c5bf6302595735a6bd9cdc7ee9669bd"
    has_verified_node = (
        f"[ -f {node_asset} ] && "
        f"printf '%s  %s\n' {node_sha256} {node_asset} | sha256sum --check --status"
    )
    apt_install_prefix = (
        'RUN if [ -f /etc/apt/sources.list.d/debian.sources ]; then '
        'sed -i "s|http://deb.debian.org|https://repo.huaweicloud.com|g" /etc/apt/sources.list.d/debian.sources; '
        'fi && apt-get update && apt-get install -y --no-install-recommends '
    )
    lo_install_line = (
        apt_install_prefix + 'libgl1 libreoffice-impress-nogui libreoffice-calc-nogui libreoffice-math-nogui '
        'fonts-wqy-zenhei fonts-wqy-microhei fonts-dejavu-core fonts-liberation fonts-opensymbol fontconfig '
        '&& fc-cache -f && rm -rf /var/lib/apt/lists/* && soffice --version'
    )
    libgl_install_line = apt_install_prefix + 'libgl1 && rm -rf /var/lib/apt/lists/*'

    def inject_apt_install(line: str) -> str:
        return (
            f"APT_INSTALL_LINE={shlex.quote(line)} "
            "awk '!done && (/^COPY[ \\t]+backend\\// || /^USER[ \\t]/) "
            "{print ENVIRON[\"APT_INSTALL_LINE\"]; done=1} {print} END {if (!done) exit 1}' "
            f"{derived}.tmp > {derived}.apt && mv {derived}.apt {derived}.tmp"
        )

    prepare_backend = (
        f" && if {has_node} && {has_contracts} && {has_soffice} && {has_libgl}; then "
        "export BACKEND_DOCKERFILE=deploy/Dockerfile.backend; "
        "else "
        f"if {has_node}; then cp deploy/Dockerfile.backend {derived}.tmp; "
        f"elif {has_verified_node}; then cp deploy/Dockerfile.backend {derived}.tmp"
        f" && printf '\nCOPY {node_asset} /usr/local/bin/node\n' >> {derived}.tmp; "
        f"else {node_stage} > {derived}.tmp; fi"
        f" && {{ if ! {has_soffice}; then {inject_apt_install(lo_install_line)}; "
        f"elif ! {has_libgl}; then {inject_apt_install(libgl_install_line)}; fi; }}"
        f" && {{ if ! {has_contracts}; then printf '\nCOPY contracts/ /contracts/\n' >> {derived}.tmp; fi; }}"
        f" && mv {derived}.tmp {derived}"
        " && { if [ -f deploy/Dockerfile.backend.dockerignore ]; then "
        f"cp deploy/Dockerfile.backend.dockerignore {derived}.dockerignore; "
        f"elif [ -f .dockerignore ]; then cp .dockerignore {derived}.dockerignore; fi; }}"
        f" && printf '\n!contracts/\n!contracts/**\n!deploy/\n!{node_asset}\n' >> {derived}.dockerignore"
        f" && export BACKEND_DOCKERFILE={derived}; fi"
    )
service_flags = "" if sync_backend else "--no-deps "
remote_cmd = (
    f"set -e; {clean_frontend_cmd}tar -xzf - -C {remote_dir}"
    f" && find {remote_dir}/backend/app {remote_dir}/contracts -type d -exec chmod a+rx {{}} +"
    + (f" && find {remote_dir}/frontend/dist -type d -exec chmod a+rx {{}} +" if sync_frontend else "")
    + f" && cd {remote_dir}{prepare_backend}"
    f" && {compose} up -d --build --wait {service_flags}{service_arg}"
    + (f" && {compose} exec -T backend sh -c "
       "'test -r /contracts/ppt-ai/manifest.schema.json && node --permission -p process.version"
       " && soffice --version && python -c \"import cv2\""
       " && python -c \"from app.render import ENGINE_LIBREOFFICE, select_engine; c=select_engine(); print(c.as_dict()); assert c.engine==ENGINE_LIBREOFFICE\"'"
       if sync_backend else "")
    + f" && {compose} ps"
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
if ($CloudData.dcs_redis.connected -ne $true -or $CloudData.obs.connected -ne $true -or
    $CloudData.maas_llm.provider -ne "maas" -or $CloudData.vision_model.provider -ne "maas") {
    throw "云端验收失败：DCS Redis、OBS、MaaS 文本模型与 MaaS 视觉模型需全部通过。"
}

Write-Host "  [OK] 首页 $BaseUrl/ -> HTTP $($HomeResp.StatusCode)" -ForegroundColor Green
Write-Host "  [OK] DCS Redis connected=$($CloudData.dcs_redis.connected) latency=$($CloudData.dcs_redis.latency_ms)ms" -ForegroundColor Green
Write-Host "  [OK] OBS connected=$($CloudData.obs.connected) bucket=$($CloudData.obs.bucket) latency=$($CloudData.obs.latency_ms)ms" -ForegroundColor Green
Write-Host "  [OK] MaaS LLM available=$($CloudData.maas_llm.available) model=$($CloudData.maas_llm.model)" -ForegroundColor Green
Write-Host "  [OK] MaaS Vision provider=$($CloudData.vision_model.provider)" -ForegroundColor Green
Write-Host "`n发布完成！" -ForegroundColor Cyan
