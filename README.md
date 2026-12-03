# 万象

**万象**是面向理工科教学、学术汇报与商业推演的**可核查交互课件与可视实验创作平台**。

它通过**「通文册」**将静态 `.pptx` / `.pdf` / 图片讲义转化为可翻页、可自由编辑、可实时调参推演的动态交互课件，也可以从零直接构建原生课件；同时通过**「定象坊」**提供积木连线式的交互实验创作画布，并在**「作品广场」**汇聚六大学科官方标本柜与社区可复刻教具。

> **核心设计原则**：统一参数模型 · 确定性计算内核 · 多视图实时同步 · 来源可溯与人工核对 · 离线单文件可用。  
> 大语言模型与视觉模型仅用于版面理解与声明式结构化生成；公式求值、微积分推演、矩阵变换与算法轨迹均由确定性内核计算，绝不执行 PPT 宏或主线程未受控脚本（定象坊 AI 规则积木仅在禁网络/DOM/存储、带 300ms 超时熔断与输出白名单清洗的隔离 Blob Web Worker 沙箱内做纯同步计算）。

---

## 一、核心功能板块

| 模块 | 路由入口 | 核心能力 |
| --- | --- | --- |
| **首页** | `/` | 核心叙事演示（静态原稿 ↔ 实时交互实验对照）、快捷上传与试玩入口 |
| **通文册** | `/living`<br>`/materials/:id/work` | 导入 `.pptx` / `.pdf` / 图片或从模板新建课件；支持自由画布编辑、嵌入交互插件、三态放映、离线 HTML 导出与工程包备份恢复 |
| **定象坊** | `/workshop`<br>`/canvas` | 个人交互教具创作工坊与自由连线画布；支持积木拼接、端口类型校验、自定义积木封装、驾驶舱 Bento 视图与独立作品发布 |
| **作品广场** | `/plaza` | 官方六大领域**标本柜**（高数 / 线代 / 物理 / 408 / 深度学习 / 办公决策）+ 社区公开教具精选、点赞收藏与一键复刻（Fork） |
| **个人主页** | `/space`<br>`/u/:userId` | 访客即用与注册账号双模式；统一管理课件、定象坊作品、自定义积木、公开代表作展台与创作者主页 |

### 1. 通文册：动态交互课件工作台
- **多源创建与高保真分离**：支持上传已有 `.pptx`、`.pdf`、图片讲义，或从预设模板直接创建原生课件。上传的 PPTX 按真实画布边界分离文字、图片、表格、图表与公式图层，保持原稿排版比例。
- **模板样册**：可按用途筛选模板，逐页预览实际生成的课件、切换配色与比例，并直接试玩示例沙盘。模板内容在 `backend/app/documents/deck_templates.json`，配色在 `contracts/deck-themes.json`；预览和创建共用原生场景生成逻辑。
- **自由编辑（`FreeDeckEditor`）**：支持文本框、图片裁剪/替换、KaTeX/MathLive 公式、矢量教学图形、动态线条/箭头、可编辑表格与多种数据图表；新建页面时可独立选择页面配色与 8 套教学版式，支持智能重排、多级撤销/重做、断网本地草稿保护与多窗口冲突合并。
- **原位交互与沙盘融合**：支持公式变量滑杆与函数曲线联动、二维矩阵/几何变换探针、图表数据筛选，并可直接一键插入 **50+ 款定象坊交互插件**或个人自制积木，在演示态与离线网页中直接操作参数与时间轴。
- **三态工作流与双形态导出**：
  - **编辑课件** ↔ **互动预览**（支持原稿双栏对照、参数基线对比、本页学习引导） ↔ **全屏放映**（隐藏作者工具，支持步序动画与演讲者备注）。
  - 支持生成**在线只读分享链接**（`/p/:shareId`）、导出**单文件离线交互 HTML**（无网络双击即演，含恢复快照的版本可导回通文册继续编辑），以及导出/导入**完整工程包（`.xsproj`）**（额外保留原始 `.pptx` 与图示清底资产）。

### 2. 定象坊：万物积木台与交互实验画布
- **模块化连线搭建（`/canvas`）**：提供参数滑杆、函数源、二维/三维图形视窗、极限/导数/黎曼积分/泰勒展开算子、数据记录仪与说明便签等积木，支持端口类型检查与多节点封装为自定义积木。
- **确定性数学与学科引擎**：内置受限表达式解析树、截断幂级数自动微分、复合数值求积、线性代数变换及经典算法步进轨迹，计算边界透明可核查。
- **驾驶舱演示与快照发布**：创作态与交互仪器态解耦，发布后生成冻结版本的公开演示页（`/work-shares/:shareId`），后续修改草稿不影响已发布链接。

### 3. 作品广场与六大学科标本柜
- **官方标本柜（`/plaza?tab=specimens`）**：系统性覆盖 **高等数学**、**线性代数**、**大学物理**、**计算机 408**（数据结构、操作系统、计算机网络等）、**深度学习**（注意力机制、反向传播等全景沙盘）与 **经管办公决策** 六大领域。
- **社区共创与复刻生态（`/plaza?tab=community`）**：支持按学科筛选与热度排序，在线试玩交互快照，并将允许复刻的作品一键 Fork 到自己的定象坊或通文册中二次创作。

---

## 二、技术栈概览

- **前端（`frontend/`）**
  - 核心框架：React 18 + TypeScript 5.6 + Vite 5 + React Router v6
  - 状态与数据：TanStack Query v5（带账号作用域隔离） + Zustand + IndexedDB/LocalStorage 本地草稿会话
  - 数学与可视化：KaTeX + MathLive（公式渲染与输入）、Mafs + Three.js（二维/三维几何与函数视窗）、XYFlow + Cytoscape + Mermaid（积木连线与原位流程图）
  - 离线运行时：独立 Vite 配置（`vite.offline.config.ts`）将交互播放器编译为内嵌单文件资源供后端打包导出
- **后端（`backend/`）**
  - Web 与存储：Python 3.11 + FastAPI + Pydantic v2 + SQLAlchemy 2.0（默认 SQLite 零配置开箱即用，生产可选 MySQL + Alembic）
  - 安全与会话：支持免登录访客签名会话与注册账号（Argon2id 密码哈希、HttpOnly Cookie、`X-CSRF-Token` 写保护、Origin 白名单与统一 `X-Request-Id` 错误收敛）
  - 文档解析与计算内核：`python-pptx`、`PyMuPDF`、`Pillow`、`NumPy`、`SymPy`、`RapidOCR` / `Pix2Text`（本地离线 OCR 兜底）及可选 PowerPoint COM / 远程图层分离服务
  - 可选 AI 适配层：解耦的声明式结构化 LLM 接口（`LLM_*`）与多模态图示转译接口（`LIVING_FIGURE_VISION_*`），默认不开启也能完整使用原生解析与手工/模板交互

---

## 三、目录结构

```text
ICT/
├── backend/                     # FastAPI 后端服务
│   ├── app/
│   │   ├── accounts/            # 账号注册、登录、个人主页与头像管理
│   │   ├── api/                 # 自动注册路由模块 (routes_*.py)
│   │   ├── db/                  # SQLAlchemy 模型与幂等建表逻辑
│   │   ├── documents/           # 通文册自由编辑场景文档、原生课件生成与图层分离
│   │   ├── engines/             # 确定性数学/物理/算法计算内核
│   │   ├── ispec/               # 交互规范 (iSpec) 识别、参数绑定与 LLM 适配器
│   │   ├── labs/                # 理工科题型提取、核对与分步轨迹求解引擎
│   │   ├── living/              # 活页图示解析与视觉转译
│   │   ├── ppt_ai/              # PPT 智能理解与本页学习服务
│   │   ├── render/              # PPTX/PDF 页面渲染管线
│   │   ├── static/offline/      # 前端构建产出的离线单文件运行时资源
│   │   ├── validators/          # Schema 与独立数学/来源核验器
│   │   ├── workshop/            # 定象坊作品存储与分享服务
│   │   ├── offline.py           # 单文件离线交互 HTML 打包器
│   │   └── project_package.py   # 可恢复工程包导出与导入校验
│   ├── scripts/                 # 开发启动与辅助脚本
│   ├── tests/                   # Pytest 后端单元与接口测试集
│   └── requirements.txt         # Python 3.11 依赖锁定清单
├── frontend/                    # React + TypeScript 前端应用
│   ├── src/
│   │   ├── api/                 # HTTP/Mock 双模客户端与 React Query Hooks
│   │   ├── canvas/              # 定象坊积木引擎、六大学科模板与自定义积木
│   │   ├── components/          # 编辑器 (editor/)、演示器 (presentation/)、广场等组件
│   │   ├── document/            # 场景文档模型、增量 diff、冲突 rebase 与版式系统
│   │   ├── ispec/               # 前端侧参数求值与交互状态同步
│   │   ├── offline/             # 离线 HTML 独立入口
│   │   ├── pages/               # 路由级页面组件
│   │   └── state/               # 账号会话与工作台偏好状态
│   ├── e2e/                     # Playwright 端到端浏览器测试
│   └── scripts/                 # 核心模型、转换与持久化校验脚本
├── contracts/                   # 前后端共享 JSON Schema 与契约定义
├── deploy/                      # Docker Compose、Nginx 与独立 Windows 图层分离服务
├── fixtures/                    # 离线 Mock 数据、黄金测试样本与评测语料
├── docs/                        # 阶段设计文档与历史方案归档
├── start-dev.ps1                # Windows 一键受控开发启动脚本（带进程归属与路由自检）
└── .env.example                 # 环境变量占位模板
```

---

## 四、本地快速启动

### 1. 环境准备
- **操作系统**：Windows 10/11（推荐；若本机装有 Microsoft PowerPoint，可直接使用高保真对象分离能力；Linux/macOS 可运行除本机 COM 分离外的全部功能，或配合远程转换节点）
- **Python**：`3.11.x`（Windows 下通过 `py -3.11` 调用）
- **Node.js**：`>= 22.6`（推荐 Node.js 22 LTS 或 24 LTS，单测使用原生 TypeScript 类型擦除能力）

### 2. 安装依赖并首次构建离线运行时

```powershell
# 1) 安装后端依赖
py -3.11 -m pip install -r backend/requirements.txt

# 2) 安装前端依赖并生成离线导出所需的静态运行时
cd frontend
npm install
npm run build:offline
cd ..
```

### 3. 一键启动前后端开发服务

仓库根目录提供了带进程身份校验、会话密钥保持与必需路由自检的启动脚本：

```powershell
powershell -ExecutionPolicy Bypass -File .\start-dev.ps1
```

启动成功后访问：
- **前端界面**：http://localhost:5173/
- **后端接口**：http://127.0.0.1:8000/ （OpenAPI 文档：`/docs`）

常用脚本参数：
```powershell
# 修改后端代码后安全重启本仓库托管的前后端进程
powershell -ExecutionPolicy Bypass -File .\start-dev.ps1 -Restart

# 仅启动后端服务
powershell -ExecutionPolicy Bypass -File .\start-dev.ps1 -BackendOnly
```
> 运行日志与进程状态记录位于 `verify/dev-*.log`；脚本会自动在 `backend/data/.dev-session-secret` 生成本地开发会话密钥，重启服务后访客材料不会丢失。

### 4. 纯前端离线演示模式（可选）
`VITE_API_BASE` 留空时前端默认走同源相对路径 `/api` 连接真实后端（本地由 Vite 代理至 8000，容器内由 Nginx 反代）。若无需启动 Python 后端、仅需浏览纯前端内置样本，请在环境变量中显式设置 `VITE_USE_MOCK=true` 后再启动 `npm run dev`，前端将切换至离线 Mock 客户端并读取 `fixtures/` 示例数据。

---

## 五、环境变量配置说明

复制根目录 `.env.example` 为 `.env`（或 `backend/.env`）即可按需覆盖默认配置。**请勿将任何真实 API Key 提交至版本库。**

| 变量分类 | 关键配置项 | 说明 |
| --- | --- | --- |
| **会话与存储** | `SESSION_SECRET`<br>`DATABASE_URL`<br>`ALLOWED_ORIGINS` | 会话签名密钥、数据库连接串（默认 `sqlite:///./data/xiangsheng.db`）与跨域白名单 |
| **上传与安全限制** | `MAX_UPLOAD_BYTES`<br>`MAX_SLIDE_PAGES`<br>`ENFORCE_CSRF` | 单文件大小上限（默认 70 MB）、单课件最大页数（默认 100 页）及写请求 CSRF 校验开关 |
| **文本识别 / 建模 LLM**<br>*(可选)* | `LLM_PROVIDER`<br>`LLM_BASE_URL`<br>`LLM_MODEL`<br>`LLM_API_KEY` | 用于复杂版面补识别与声明式建模；设为 `none` 或留空密钥时完全走本地确定性解析 |
| **图示视觉转译模型**<br>*(可选)* | `LIVING_FIGURE_VISION_PROVIDER`<br>`LIVING_FIGURE_VISION_BASE_URL`<br>`LIVING_FIGURE_VISION_MODEL`<br>`LIVING_FIGURE_VISION_API_KEY` | 独立多模态配置，仅在用户主动对某张图片触发视觉矢量化/流程图转译时调用 |
| **远程图层分离服务**<br>*(可选)* | `LAYER_EXPORT_SERVICE_URL`<br>`LAYER_EXPORT_SERVICE_TOKEN` | 当主后端运行在 Linux 容器或无 Office 环境时，可将 PPTX 图层分离委托给独立 Windows 节点 |

---

## 六、测试、校验与生产构建

```powershell
# 后端单元与接口测试
cd backend
py -3.11 -m pytest -q

# 前端核心契约检查、单元测试与类型检查
cd ../frontend
npm test
npm run typecheck

# 生产全量构建（同时构建在线前端 dist 与离线单文件运行时）
npm run build
```

如需运行 Playwright 浏览器端到端验收（请先通过 `start-dev.ps1` 启动本地服务）：
```powershell
cd frontend
npm run test:ppt-ai:e2e
```

---

## 七、部署与工程边界说明

### 容器化与跨平台部署
- **Docker Compose 部署**：见 [deploy/README.md](deploy/README.md)，提供 `nginx` 前端静态托管 + `/api/` 反向代理 + 非 root `FastAPI` 后端容器编排：
  ```bash
  cp .env.example .env
  docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
  ```
- **独立 Windows 对象分离节点**：当主服务部署在 Linux 时，可按 [deploy/windows-layer-service/README.md](deploy/windows-layer-service/README.md) 单独部署 PowerPoint 图层导出微服务；未配置时系统会对新建原生课件保持完整编辑能力，并对外部导入 PPTX 给出清晰状态提示。

### 使用边界与产物区分
1. **离线交互 HTML vs. `.xsproj` 工程包**：
   - **下载离线交互课件（`.html`）** 支持无网络双击即演。含恢复快照的文件在 64 MB 内可导回通文册继续编辑。超过上限时改为仅展示的 HTML；若仅展示的文件仍超过 64 MB，请拆分课件后再导出。
   - **导出工程包（`.xsproj`）** 在保留全部自由编辑场景与交互配置的基础上，额外完整打包原始 `.pptx` 与图示分层清底资产，适合完整源文件级跨设备归档迁移。
2. **安全与计算可信边界**：
   - 平台绝不执行任何 PPT 宏（`.pptm`）或主线程脚本；定象坊 AI 规则积木（`aiRuleBlock`）仅在隔离的 Blob Web Worker 沙箱（禁用网络/DOM/本地存储、单次求值 300ms 超时熔断、输出结构白名单清洗）中运行确定性同步计算。
   - 涉及图片公式或缺失条件的内容会进入「待核对」状态，允许对照原稿手动修正后再交由确定性内核重算。
