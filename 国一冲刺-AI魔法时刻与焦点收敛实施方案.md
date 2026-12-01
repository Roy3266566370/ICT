# 万象（WANXIANG）国一冲刺实施方案：AI 魔法时刻一镜到底 & 产品焦点收敛

> **文档定位**：面向后续执行开发的工程师或 Coding Agent 的可直接落地实施方案。  
> **核心目标**：在不破坏现有 21 万行底座、不删减已有学科资产的前提下，聚焦解决华为 ICT 大赛创新赛（赛题 1）国赛评审中的两大核心扣分项：  
> 1. **强化「AI 创新应用」的 30 秒一镜到底魔法时刻**（把已有的华为云 ModelArts MaaS `PageLab` 引擎、安全沙箱校验与 DCS Redis 缓存从二级菜单推到主舞台 C 位）；  
> 2. **实施「前台窄而深 + 后台生态背书」的漏斗收敛**，消除广而不深与边角缺陷带来的评委信任折损。

---

## 一、总体架构策略（红线与边界）

1. **绝不恢复硬编码规则**：不回退 `ded8b06` 删除的 `auto_math.py / math_scene.py / matrix_ocr.py`，所有 AI 交互生成均基于现有的真实大模型引擎（`backend/app/ppt_ai/page_lab.py` + 华为云 ModelArts MaaS `deepseek-v4.1-flash-1017`）。
2. **绝不删减底层学科资产**：6 大学科与 50+ 模板完整保留在仓库与「作品广场 → 扩展生态」中，只重构前台信息层级与默认聚焦视图。
3. **零破坏现有契约与测试**：所有新增字段均采用向后兼容的可选字段，确保既有后端 `pytest` 与前端 `npm test / typecheck` 全绿。
4. **品牌口径统一**：所有新增 UI 文案统一使用 **「万象」**（不再出现「象生」或「题目实验室」等旧名），云能力显式标注 **华为云 ModelArts MaaS / DCS Redis / OBS**。

---

## 二、问题 1 实施方案：打造 30 秒一镜到底「AI 活页剧场 + 独立验证报告」

### 2.1 目标用户体验主线（30 秒一镜到底）

```text
[Step 1 · 入口前置] 首页/通文册上传陌生 PPT（或点「一键盲测样本」）
        ↓（上传解析完成自动进入通文册工作台）
[Step 2 · 主动发现] 顶部自动浮出「✦ 华为云 MaaS 智能发现条」：推荐最适合生成交互实验的页码 → 点击【一键生成本页 AI 实验】
        ↓（弹出宽屏原稿对照舞台，拒绝干等）
[Step 3 · 透明流水线] 展示 4 阶段实时进度：
   ① 提取原页图示与文字 → ② 华为云 MaaS 视觉理解与声明式建模 → ③ 静态安全审查与沙箱边界试跑 → ④ ViewAST 契约验收通过
   （若命中 DCS Redis 语义缓存，直接亮出绿色徽章「⚡ DCS 缓存命中 · XXms」）
        ↓（生成完成自动切入双栏舞台）
[Step 4 · 调参 + 验证高潮]
   • 左侧：原始静态 PPT 页（原稿对照，随时核对来源）
   • 右侧：AI 生成的实时交互实验（滑杆 + 时间轴 + 画布 drag-handle 拖动）
   • 底部/顶部一键展开：「AI × 沙箱/契约独立验证报告卡」（三栏：AI 提出了什么 / 沙箱与内核核验了什么 / 一致性与安全裁决）+ 【一键挂载回本页 PPT】
```

---

### 2.2 后端改造清单（轻量增量，零额外大模型开销）

#### 任务 B1：为 `PageLab` 补齐结构化「独立验证报告（`verification`）」字段
- **精准文件**：`backend/app/ppt_ai/page_lab.py`
- **现状**：`generate_page_lab()` 与 `validate_lab()` 已经执行了完整的 `validate_program_static()` 静态安全黑名单扫描、隔离 Node 子进程边界试跑、`validate_view_ast()` 契约校验和动态变化验证，但这些宝贵的验证事实在返回 JSON 时被丢弃了。
- **改动要求**：
  1. 在 `validate_lab()` 内部收集验证遥测（不改变原有校验逻辑与报错语义），或在 `generate_page_lab()` 返回的 `lab` 字典中追加可选字段 `verification`：
     ```json
     {
       "status": "passed",
       "static_security_check": "passed",
       "forbidden_apis_blocked": ["fetch", "window", "document", "eval", "Function", "while(true)"],
       "sandbox_dry_run": "passed",
       "view_ast_valid": true,
       "dynamic_response_verified": true,
       "tested_samples": 6,
       "node_count": 18,
       "param_count": 3,
       "drag_handle_count": 1,
       "timeline_stops": 4,
       "visual_brief_used": true,
       "cache_hit": false,
       "duration_ms": 6840,
       "ai_proposal": {
         "model": "deepseek-v4.1-flash-1017",
         "vision_model": "deepseek-v4.1-flash-1017",
         "pipeline": "vision_describe+text_code",
         "attempts": 1,
         "title": "...",
         "param_labels": ["矩阵系数 a", "矩阵系数 b"],
         "source_page": 3,
         "source_excerpt": "提取自本页前 120 字原文摘要"
       }
     }
     ```
  2. 当 `response.finish_reason == "cached"`（命中华为云 DCS Redis 语义缓存）时，将 `verification.cache_hit` 标为 `true`。
  3. 对历史缓存文件（无 `verification` 字段的旧 `p{page_no}.json`）在前端做兼容兜底，不破坏老数据读取。

#### 任务 B2：新增轻量「高价值可互动页推荐」接口（零额外 LLM 耗时）
- **精准文件**：`backend/app/api/routes_ppt_ai.py`
- **新增端点**：`GET /api/v1/materials/{material_id}/ai-recommendations`
- **实现逻辑（纯本地轻量启发式打分，耗时 < 20ms，不阻塞上传）**：
  - 读取该材料各页已解析的 `PageRecord` / `ElementRecord`（及已有 `load_cached_lab()` 状态）；
  - 按四类客观信号给每页打分（仅用于**推荐用户先点哪一页触发 MaaS**，绝不做硬编码生成）：
    1. 已有缓存的 `PageLab`（直接标 `ready: true`，点击秒开）；
    2. 包含数学公式/符号（`=`, `∑`, `∫`, `→`, `矩阵`, `向量`, `导数`, `梯度`, `概率` 等）或图表/表格元素；
    3. 包含经营/决策/数值对比关键词（`预算`, `成本`, `ROI`, `方案`, `增长率`, `单价`, `敏感性` 等）；
    4. 包含图示/图片对象且非纯封面页（过滤第 1 页标题页和末页“谢谢/致谢”页）。
  - 返回 Top 3 推荐页列表：
    ```json
    {
      "material_id": "mat_xxx",
      "total_pages": 12,
      "recommended_pages": [
        {
          "page_no": 3,
          "title": "矩阵的每一列是一个基向量的去向",
          "reason": "检测到公式/向量图示结构，适合生成可调参实验",
          "has_cached_lab": false
        }
      ]
    }
    ```

---

### 2.3 前端改造清单（把 AI 推到舞台正中）

#### 任务 F1：通文册工作台顶部「✦ 华为云 MaaS 智能发现横幅」
- **精准文件**：
  - `frontend/src/api/pptAI.ts`（新增 `getAiRecommendations(materialId)`）
  - `frontend/src/pages/MaterialDeckPage.tsx` 或 `frontend/src/components/presentation/DeckPlayer.tsx`
- **交互设计**：
  1. 进入通文册互动预览态后，自动拉取 `/ai-recommendations`；
  2. 在画布正上方显示一条可关闭、不遮挡正文的纤细高亮引导条（仅在非全屏演示态显示）：
     - 文案示例：`✦ 华为云 MaaS 已扫描全册 {N} 页 · 推荐第 {p} 页《{title}》适合生成可调参实验`
     - 操作按钮：
       - 若当前不在推荐页：`【跳至第 {p} 页并生成实验 ✦】`（一步跳转 + 自动打开 AI 剧场开始生成）
       - 若当前就在推荐页：`【一键生成本页 AI 实验 ✦】`
       - 若本页已有生成好的实验：`【查看本页 AI 实验与验证报告 ✦】`
  3. 允许用户点击 `×` 临时收起，不干扰日常阅读编辑。

#### 任务 F2：升级为「宽屏一镜到底 AI 实验剧场 + 4 阶段透明进度流」
- **精准文件**：
  - 新增 `frontend/src/components/ppt-ai/PageLabStageModal.tsx` + `PageLabStageModal.module.css`
  - 复用现有 `frontend/src/components/ppt-ai/LabCanvas.tsx`（修复此前 QA 报告中侧栏内嵌预览压扁为细条的问题，改为宽屏 `min-height: 420px` 双栏布局）
- **三态清晰展示**：
  1. **生成中（4 阶段透明流水线）**：
     - 展示 4 个有序步骤并随耗时平滑推进高亮：
       - Step 1：`提取原页图文与渲染截图`
       - Step 2：`华为云 ModelArts MaaS 视觉理解与声明式实验生成`
       - Step 3：`静态安全黑名单扫描与沙箱边界试跑`
       - Step 4：`ViewAST 契约与动态响应验收`
     - 显示已用秒数与“由华为云 ModelArts MaaS 驱动”角标，彻底消除干等焦躁感。
  2. **生成完成（左右原稿对照舞台）**：
     - **左栏（约 38%）**：当前 PPT 原页高清图 + 原页摘录（方便评委肉眼对照 AI 是否忠于原稿）；
     - **右栏（约 62%）**：宽敞的 `LabCanvas` 交互舞台（参数滑杆 + 连续播放时间轴 + 画布直接拖拽手柄 `drag-handle`）；
     - **顶部操作栏**：`【查看独立验证报告】`（带绿色 `✅ 安全与契约已验` 徽章）+ `【一键挂载到本页 PPT】` + `【重新生成】`。
  3. **独立验证报告卡片（`VerificationReportCard`）**：
     - 默认在剧场下方以紧凑摘要条呈现，点击可展开完整三栏“质检合格证”：
       - **栏 1 · AI 提出了什么（MaaS 提案）**：模型名（`deepseek-v4.1-flash-1017`）、视觉读图是否启用、生成参数清单、来源页码与原文摘录；
       - **栏 2 · 系统独立核验了什么（安全与契约）**：静态黑名单拦截项（禁网络/DOM/eval/死循环）、隔离沙箱边界试跑点数、ViewAST 图元数量与交互手柄数、动态演化核验结果；
       - **栏 3 · 裁决与云端加速状态**：`✅ 100% 通过可信执行校验` + 耗时 `X.Xs`（若 `cache_hit: true`，高亮绿色徽章 `⚡ 华为云 DCS Redis 语义缓存命中`）。

---

## 三、问题 2 实施方案：前台「窄而深」漏斗聚焦 & 黄金路径零缺陷

### 3.1 信息层级重构（不删代码，只做前台收敛）

#### 任务 F3：首页单一主线收束（`HomePage.tsx`）
- **精准文件**：`frontend/src/pages/HomePage.tsx`、`frontend/src/components/home/ecosystem/`
- **改动要求**：
  1. **首屏唯一主动作强化**：把「上传任意 PPT / PDF / 图片 → 30 秒生成可核查交互实验」按钮与拖拽区放在首屏最醒目位置；
  2. **增加 2 个「一键盲测体验」快捷入口**（紧贴上传按钮下方）：
     - 样本 1：**《线性代数 · 矩阵变换》**（理工科数学标杆，演示矢量/矩阵参数联动 + AI 实验生成）；
     - 样本 2：**《商业预算与 ROI 敏感性推演》**（办公决策破圈标杆，演示动态成本/利润联动）；
     - *说明*：点击直接打开预置的公开演示材料或触发模板导入，确保评委在手头没有 PPT 文件时也能 30 秒完整体验。
  3. **收束底部模板快捷标签**：将 `WORKSHOP_TEMPLATES` 从 5 个跨学科链接收敛为 **4 个旗舰高光模板**（聚焦高数、线代、深度学习、商业推演：如「斜率场与 RK4」「矩阵空间变换」「梯度下降地形」「单位经济与敏感性热图」），把 408/物理移出首页首屏推荐。

#### 任务 F4：作品广场与定象坊分级展示（`PlazaPage.tsx`、`WorkshopPage.tsx`）
- **精准文件**：`frontend/src/pages/PlazaPage.tsx`、`frontend/src/pages/WorkshopPage.tsx`
- **改动要求**：
  1. **官方标本柜改为「核心旗舰 + 扩展生态」两级结构**：
     - 默认优先展示 **4 个核心旗舰领域**（`高等数学`、`线性代数`、`深度学习`、`办公决策`），并把经过严格 QA 验真的精选模板置顶；
     - 将 `大学物理`、`计算机 408` 归入可展开的 **「扩展学科生态（验证平台跨学科泛化能力）」** 区域，不作为默认首屏焦点，避免评委在 10 分钟内误点未聚焦的冷门复杂模板。
  2. **定象坊定位文案统一**：在 `/workshop` 顶部副标题明确其与通文册的关系——*“为陌生 PPT 定制专属交互组件：用自然语言让华为云 MaaS 自动搭积木连线、在 300ms 熔断沙箱中生成规则积木，并一键嵌入通文册课件。”*

---

### 3.2 黄金演示路径专项扫雷清单（QA 必清红线）

请执行开发的 Agent 在完成上述改造后，**逐项核验并清零**以下直接影响 10 分钟评委演示的高危体验问题（如已在前期收口中修复则做回归确认，若仍残留则必须修复）：

| 编号 | 黄金路径检查项 | 对应文件/路由 | 验收标准（必须 100% 通过） |
| :---: | :--- | :--- | :--- |
| **Q1** | 首页 §01 引导剧场与 §02 精选实验 Tab | `HomePage.tsx` / `GuidedWalkthrough.tsx` / `WorkshopLabsSection.tsx` | 第 1→2→3→4 步顺序切换无跳步，所有预设按钮与全部 Tab 点击均有实时响应；深底卡片文字高对比度清晰可读。 |
| **Q2** | 定象坊只读分享页滑杆可交互 | `/work-shares/:shareId` (`WorkSharePage.tsx`) | 打开公开分享链接后，读者可**自由拖动所有参数滑杆并看到图像实时重算**，且卡片上不残留 `×` 删除按钮与缩放角标。 |
| **Q3** | 通文册只读分享页 `/p/:shareId` | `SharePage.tsx` | 所有页面缩略图均保留原页标题（不退化为泛化「第 2 页」），嵌入的交互实验与离线 HTML 导出均可正常调参。 |
| **Q4** | 陌生 PPT 宽屏 AI 交互舞台 | `PageLabStageModal.tsx` + `LabCanvas.tsx` | 交互画布高度 >= 420px 不压扁，顶部按钮不折行，原稿对照图清晰可见，验证报告卡片数据完整无 `undefined`。 |
| **Q5** | 定象坊 AI 规则积木 300ms 熔断演示 | `CanvasPage.tsx` + `ruleSandbox.ts` | 现场输入死循环代码（如 `while(true){}`）或 `fetch(...)`，沙箱在 ~300ms 内明确拦截并展示友好中文安全告警，主页面零卡顿。 |
| **Q6** | 云端健康自检与纯华为云校验 | `GET /api/v1/health/cloud` | `dcs_redis.connected === true`、`obs.connected === true`、`maas_llm.provider === "maas"`、`vision_model.provider === "maas"`。 |

---

## 四、实施顺序与自动化验收标准

### 推荐执行顺序（预计 1~2 天可全部闭环）
1. **Phase 1（后端，约 2~3 小时）**：完成 **B1（`PageLab` 验证报告遥测字段）** + **B2（`/ai-recommendations` 轻量推荐接口）** + 补充对应 `pytest` 单元测试；
2. **Phase 2（前端核心魔法时刻，约 4~6 小时）**：完成 **F1（MaaS 智能发现横幅）** + **F2（宽屏原稿对照 AI 剧场 + 4 阶段进度流 + 三栏独立验证报告卡）**；
3. **Phase 3（焦点收敛与扫雷，约 3~4 小时）**：完成 **F3（首页主线收束 + 盲测样本入口）** + **F4（广场核心旗舰与扩展生态分级）** + 清零 **Q1~Q6**；
4. **Phase 4（构建、回归与一键云端部署）**：
   ```powershell
   # 1. 后端测试
   cd backend && py -3.11 -m pytest -q tests/test_huaweicloud_adapters.py tests/test_vision_chart_bridge.py

   # 2. 前端类型检查与单测
   cd ../frontend && npm run typecheck && npm test

   # 3. 一键全量同步部署到华为云 Flexus L 并自动探活
   cd .. && powershell -ExecutionPolicy Bypass -File .\deploy-flexus.ps1
   ```
5. **Phase 5（公网实机彩排）**：直接在 `http://<SERVER_IP>:8080` 上用手机和电脑各跑一遍 30 秒一镜到底主线 + 离线 HTML 断网打开，确认零报错后即可定稿录屏与答辩！
