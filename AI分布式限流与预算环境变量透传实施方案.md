# 万象（WANXIANG）AI 分布式限流接入与预算变量透传实施方案

> **核验结论**：经对照当前仓库源码逐行复核，两个缺口 **100% 存在（`CONFIRMED`）**：
> 1. **缺口 1（`CONFIRMED`）**：`backend/app/cloud/dcs_redis.py:177` 已实现基于 Redis ZSET 的滑动窗口限流方法 `check_sliding_rate_limit()`，但全代码库中 **0 处调用**；所有会消耗 ModelArts MaaS Token 的 AI 写端点仅受单任务预算约束，缺少按「会话/用户 + 客户端 IP」维度的频率上限与日配额封顶，存在反复创建新任务刷爆额度的风险。
> 2. **缺口 2（`CONFIRMED`）**：`deploy/docker-compose.yml` 的 `backend.environment` 中缺失 `PPT_AI_MAX_LLM_TOKENS`、`PPT_AI_MAX_ARTIFACT_BYTES`、`PPT_AI_LEARNING_BROWSER_TIMEOUT_S`、`PPT_AI_VIEW_TIMEOUT_MS`、`PPT_AI_INLINE_DISPATCH` 等配置项透传，导致在云端 `.env` 中覆盖这些预算/超时参数时无法生效。
>
> **实施说明**：本方案面向执行开发的工程师或 Coding Agent，改动高度聚焦、向后兼容，本地无 Redis 时优雅放行不破坏既有单测。

---

## 一、缺口 1 实施方案：将华为云 DCS Redis 滑动窗口限流接入全部 AI 计费端点

### 1.1 新增配置项（`backend/app/settings.py`）
在 `Settings` 的 `# --- 华为云 DCS Redis 分布式缓存与限流 ---` 区块下追加（默认值兼顾防刷与不误伤正常评审演示）：

```python
    ai_rate_limit_enabled: bool = Field(
        default=True,
        description="是否启用基于 DCS Redis 的 AI 接口分布式滑动窗口限流；未配置 Redis 时自动降级放行",
    )
    ai_rate_limit_window_s: int = Field(
        default=600,
        ge=10,
        le=86400,
        description="短周期滑动窗口时长（秒），默认 10 分钟",
    )
    ai_rate_limit_session_max: int = Field(
        default=20,
        ge=1,
        le=1000,
        description="单会话在短周期窗口内允许触发的最大 AI 计费请求次数",
    )
    ai_rate_limit_ip_max: int = Field(
        default=40,
        ge=1,
        le=5000,
        description="单客户端 IP 在短周期窗口内允许触发的最大 AI 计费请求次数",
    )
    ai_rate_limit_daily_ip_max: int = Field(
        default=150,
        ge=1,
        le=50000,
        description="单客户端 IP 每 24 小时允许触发的最大 AI 计费请求次数（硬封顶防刷费用）",
    )
```

---

### 1.2 封装统一的 AI 限流守卫模块（新增 `backend/app/cloud/ai_rate_limit.py`）
新建轻量模块 `backend/app/cloud/ai_rate_limit.py`，并在 `backend/app/cloud/__init__.py` 导出：

1. **真实客户端 IP 提取（兼容 Nginx 反代）**：
   - 编写 `extract_client_ip(request: Request) -> str`：
     - 优先读取 `request.headers.get("x-real-ip")`（`deploy/nginx.conf` 已注入 `X-Real-IP $remote_addr`）；
     - 其次读取 `request.headers.get("x-forwarded-for")` 的首个非空段；
     - 最后回退 `request.client.host if request.client else "unknown"`；
     - 避免 Docker 网桥场景下全员共享同一容器网桥 IP 导致误伤。
2. **双维度 + 日封顶校验函数**：
   ```python
   def enforce_ai_rate_limit(
       request: Request,
       *,
       session_id: str | None = None,
       scope: str = "ai_call",
   ) -> None:
   ```
   - 若 `not settings.ai_rate_limit_enabled` 或 `not get_redis_client().enabled` → 直接 `return`（本地开发与无 Redis 单元测试 100% 静默放行）；
   - 按顺序检查 3 道防线（均复用 `dcs.check_sliding_rate_limit()`）：
     1. **会话短窗限流**：`scope=f"{scope}:sid"`, `identifier=session_id`, `window_s=settings.ai_rate_limit_window_s`, `limit=settings.ai_rate_limit_session_max`（仅当 `session_id` 非空时校验）；
     2. **IP 短窗限流**：`scope=f"{scope}:ip"`, `identifier=client_ip`, `window_s=settings.ai_rate_limit_window_s`, `limit=settings.ai_rate_limit_ip_max`；
     3. **IP 24 小时硬封顶**：`scope="ai_daily:ip"`, `identifier=client_ip`, `window_s=86400`, `limit=settings.ai_rate_limit_daily_ip_max`；
   - **触发拦截时**：调用项目已有统一错误工厂 `from ..schemas.errors import rate_limited` 抛出 `HTTP 429 RATE_LIMITED`（附带 `retry_after_seconds`），提示：
     `f"AI 调用过于频繁，请在 {retry_after} 秒后再试"`；
   - **原子性注意**：若前一道校验已写入 ZSET、后一道被拒绝，允许保持简单实现（极低频边缘情况不影响体验），或在 `dcs_redis.py` 中拆出只读检查与写入（推荐后者或先查日封顶→再查 IP 短窗→最后查会话短窗，减少无效写入）。
3. **只读统计观测**：
   - 在 `DcsRedisClient` 中增加 `self._rate_limited_count = 0` 计数器，并在 `health_check()` 返回字典中增加 `"rate_limited_count": rate_limited_count`；
   - 这样在 `/api/v1/health/cloud` 中可直接向评委展示 DCS Redis 同时承担了 **语义缓存 + 分布式限流** 两项生产级能力。

---

### 1.3 精准挂载到所有消耗大模型 Token 的写端点

| 路由文件 | 目标端点 | 接入位置与关键细节 |
| :--- | :--- | :--- |
| **`backend/app/api/routes_ppt_ai.py`** | `POST /api/v1/materials/{material_id}/ai-tasks`（创建规划/补充实验/专用视图等异步 AI 任务） | 在权限与入参校验之后、`enqueue_task()` 之前调用 `enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="ppt_ai_task")`。**注意**：若为幂等重放（已存在相同 `operation_id`），先返回已有任务，不重复扣配额。 |
| **`backend/app/api/routes_ppt_ai.py`** | `POST /api/v1/materials/{material_id}/pages/{page_no}/page-lab`（单页 AI 交互实验生成） | **关键防误伤**：先检查 `if not body.force` 且 `load_cached_lab(material.id, page_no)` 命中时**直接返回缓存、不扣限流次数**；仅在真正需要调用 `generate_page_lab()` 前调用 `enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="page_lab")`。 |
| **`backend/app/api/routes_ppt_ai_learning.py`** | `POST /api/v1/materials/{material_id}/pages/{page_no}/learning-qa`（视觉模型问答） | 在校验归属与页码之后、调用 `answer_question()` 之前调用 `enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="learning_qa")`。 |
| **`backend/app/api/routes_ppt_ai_learning.py`** | `POST .../ai-learning/prepare`、`explain`、`ask` 等触发模型调用的任务创建端点 | 在校验通过后、真正入队新任务前调用 `enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="learning_task")`。 |
| **`backend/app/api/routes_workshop.py`** | `POST /api/v1/workshop/ai-rule-block`<br>`POST /api/v1/workshop/ai-rule-fuse`<br>`POST /api/v1/workshop/summarize-composite`<br>`POST /api/v1/workshop/ai-compose` | 在调用底层 LLM 函数前统一调用 `enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="workshop_ai")`。 |
| **`backend/app/api/routes_documents.py`** | 触发视觉转译/AI 关系生成/AI 大纲生成课件的 POST 端点（如有调用 `LivingVisionClient` 或 `PPTAIClient`） | 在调用模型前统一加上 `enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="document_ai")`。 |

---

## 二、缺口 2 实施方案：补齐 `docker-compose.yml` 与 `.env.example` 预算与限流变量透传

### 2.1 `deploy/docker-compose.yml` 补齐透传
在 `services.backend.environment` 中补齐以下缺失变量（紧挨现有 `PPT_AI_*` 与 `REDIS_*` 区块）：

```yaml
      # 补齐原缺失的 PPT AI 预算与运行时上限透传
      PPT_AI_MAX_LLM_TOKENS: "${PPT_AI_MAX_LLM_TOKENS:-4096}"
      PPT_AI_MAX_ARTIFACT_BYTES: "${PPT_AI_MAX_ARTIFACT_BYTES:-8388608}"
      PPT_AI_LEARNING_BROWSER_TIMEOUT_S: "${PPT_AI_LEARNING_BROWSER_TIMEOUT_S:-60.0}"
      PPT_AI_VIEW_TIMEOUT_MS: "${PPT_AI_VIEW_TIMEOUT_MS:-200}"
      PPT_AI_INLINE_DISPATCH: "${PPT_AI_INLINE_DISPATCH:-true}"

      # 新增 AI 分布式限流参数透传（基于华为云 DCS Redis）
      AI_RATE_LIMIT_ENABLED: "${AI_RATE_LIMIT_ENABLED:-true}"
      AI_RATE_LIMIT_WINDOW_S: "${AI_RATE_LIMIT_WINDOW_S:-600}"
      AI_RATE_LIMIT_SESSION_MAX: "${AI_RATE_LIMIT_SESSION_MAX:-20}"
      AI_RATE_LIMIT_IP_MAX: "${AI_RATE_LIMIT_IP_MAX:-40}"
      AI_RATE_LIMIT_DAILY_IP_MAX: "${AI_RATE_LIMIT_DAILY_IP_MAX:-150}"
```

### 2.2 `.env.example` 同步文档化
在仓库根目录 `.env.example` 对应段落补齐上述 `PPT_AI_MAX_LLM_TOKENS`、`PPT_AI_MAX_ARTIFACT_BYTES`、`PPT_AI_LEARNING_BROWSER_TIMEOUT_S` 与 `AI_RATE_LIMIT_*` 占位注释，保持代码、Compose 与模板三处完全一致。

---

## 三、必补单元测试与验收标准

### 3.1 新增/扩展单元测试（`backend/tests/test_huaweicloud_adapters.py`）
1. **无 Redis 降级放行测试**：`redis_host=""` 时连续调用 `enforce_ai_rate_limit()` 超过阈值不抛异常；
2. **滑动窗口拦截测试（Mock Redis）**：配置 `ai_rate_limit_session_max=2`，前 2 次放行、第 3 次抛出 `ApiError`（`status_code == 429`、`code == ErrorCode.RATE_LIMITED`、且包含 `retry_after_seconds >= 1`）；
3. **IP 提取测试**：验证 `X-Real-IP`、`X-Forwarded-For: 1.2.3.4, 10.0.0.1` 与直连回退三种路径解析正确；
4. **缓存命中不扣配额测试**：`POST .../page-lab` 在 `force=False` 且命中已有缓存时，不触发 `enforce_ai_rate_limit`；
5. **Compose 透传静态检查测试**：解析 `deploy/docker-compose.yml`，断言 `PPT_AI_MAX_LLM_TOKENS`、`PPT_AI_MAX_ARTIFACT_BYTES`、`PPT_AI_LEARNING_BROWSER_TIMEOUT_S` 与 `AI_RATE_LIMIT_*` 均已声明在 `services.backend.environment` 中。

### 3.2 回归与云端部署验收命令
```powershell
# 1. 本地后端测试
cd backend
py -3.11 -m pytest -q tests/test_huaweicloud_adapters.py tests/test_vision_chart_bridge.py

# 2. 校验 docker-compose 语法
cd ..
py -3.11 -c "import yaml; yaml.safe_load(open('deploy/docker-compose.yml', encoding='utf-8')); print('compose yaml ok')"

# 3. 一键同步后端与 compose 到华为云 Flexus L 并自动探活
powershell -ExecutionPolicy Bypass -File .\deploy-flexus.ps1 -BackendOnly
```
部署完成后，访问 `http://<SERVER_IP>:8080/api/v1/health/cloud`，确认 `dcs_redis.connected === true` 且新增 `rate_limited_count` 字段正常返回。
