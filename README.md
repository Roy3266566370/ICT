# 万象

万象是一个交互课件与可视实验创作平台，面向理工科教学、学术演示和数据推演。你可以把已有讲义编辑成可调参的课件，也可以在画布上用积木搭建实验，再将实验嵌进课件或独立发布。

## 从哪里开始

| 入口 | 可以做什么 |
| --- | --- |
| 通文册 `/living` | 导入 PPTX、PDF 或图片，从模板新建课件，或恢复已导出的课件工程。 |
| 定象坊 `/workshop`、`/canvas` | 搭建交互实验、封装可复用积木、试运行并发布作品。 |
| 作品广场 `/plaza` | 试玩官方标本和社区教具，复刻允许二次创作的社区作品。 |
| 个人空间 `/space` | 管理课件、实验作品和个人资料。登录后可管理公开代表作和创作者主页。 |

### 通文册 · 让课件可以操作

- **创建和编辑。** 从模板选择配色与比例，或导入已有原稿。工作台支持文本、图片、公式、图形、表格和图表，可在编辑、互动预览和全屏放映之间切换，也可并排查看当前页与原稿。PPTX 预览和对象分离的保真度取决于转换环境。
- **把实验嵌到页内。** 可插入定象坊插件，例如用滑杆观察函数曲线、矩阵变换或物理量之间的变化。配置模型后，可从当前页生成实验，对照原稿查看来源和验证结果，用文字要求修改，并将实验挂载到该页。启用本页学习后，还可使用讲解、提问和练习。
- **分享和导出。** 在工作台打开「导出与分享」，按使用场景选择产物。

| 产物 | 用途 |
| --- | --- |
| 在线分享链接 `/p/:shareId` | 在浏览器中只读查看和操作已发布课件。 |
| 单文件交互 HTML | 断网时打开课件并操作受支持的交互。含恢复快照的 HTML 可重新导入通文册。 |
| `.xsproj` 工程包 | 备份和迁移可编辑课件，保留交互配置以及工程中的原稿与分层素材。 |
| `.pptx` | 在 PowerPoint 或 WPS 中打开。需要保留网页交互时，选择在线分享或交互 HTML。 |

### 定象坊 · 从积木搭建实验

- **手动编排。** 将滑杆、函数、计算规则、二维或三维视图等积木按端口连线。可把多块积木封装为个人积木，通过 JSON 蓝图导入和导出。
- **AI 搭实验。** 配置文本模型后，可以用自然语言描述整套实验，也可以给当前画布自动连线。编排会复用内置或个人积木，按需生成并校验规则积木。应用前可预览新增积木、连线和端口兼容情况。
- **演示与复用。** 在「交互仪器态」调参并查看结果。实验可以嵌入通文册，也可以发布为独立快照，分享地址为 `/work-shares/:shareId`。

### 作品广场与个人空间

官方标本柜覆盖高等数学、线性代数、大学物理、计算机 408、深度学习和办公决策。社区区可按学科浏览、在线试玩，并将开放复刻的教具复制到自己的画布。进入网站即可用访客会话体验，注册和登录后可集中管理作品及公开主页 `/u/:userId`。邮箱注册需要验证码。

## 本地运行

准备 **Python 3.11** 和 **Node.js 22 LTS**。以下 Windows 命令从仓库根目录运行，需要 Python 启动器 `py`。

```powershell
py -3.11 -m pip install -r backend/requirements.txt
npm --prefix frontend ci
npm --prefix frontend run build:offline
powershell -ExecutionPolicy Bypass -File .\start-dev.ps1
```

启动后打开 [万象首页](http://localhost:5173/) 或 [FastAPI 文档](http://127.0.0.1:8000/docs)。前端开发服务器将 `/api` 请求代理到 `127.0.0.1:8000`。默认使用 SQLite，数据库位于 `backend/data/xiangsheng.db`。

- 后端源码或配置有改动时，可用 `powershell -ExecutionPolicy Bypass -File .\start-dev.ps1 -Restart` 重启脚本托管的服务。加 `-BackendOnly` 可只启动后端。
- 启动日志位于 `verify/dev-*.log`。未配置 `SESSION_SECRET` 时，启动脚本使用 `backend/data/.dev-session-secret` 保存本地会话密钥。
- 在 Linux 或 macOS 上，用 `python3.11 -m pip install -r backend/requirements.txt` 安装 Python 依赖，运行上述两条 npm 安装和构建命令，然后在两个终端分别执行 `python3.11 backend/scripts/dev_run.py` 和 `npm --prefix frontend run dev`。
- 只想浏览内置样本时，可从根目录在 PowerShell 执行 `$env:VITE_USE_MOCK = 'true'` 和 `npm --prefix frontend run dev`。该模式使用仓库中的示例数据。

## 配置与部署

本地基础编辑、模板和手工画布可直接使用。需要配置时，将 [`.env.example`](.env.example) 复制为根目录 `.env`，然后按需填写。真实密钥只存放在服务端环境变量或本地 `.env` 中。

| 场景 | 配置 |
| --- | --- |
| 会话与数据 | `SESSION_SECRET`、`DATABASE_URL`、`ALLOWED_ORIGINS`。生产 HTTPS 设置 `SESSION_COOKIE_SECURE=true`。 |
| 导入限制 | `MAX_UPLOAD_BYTES` 默认 70 MiB，`MAX_SLIDE_PAGES` 默认 100 页。 |
| 模型能力 | `LLM_*` 配置通用模型，`LIVING_FIGURE_VISION_*` 配置图片转译模型。需要本页学习时启用 `PPT_AI_LEARNING_ENABLED`。 |
| 邮箱注册 | `MAIL_PROVIDER` 配合 `SMTP_*` 或 `BREVO_*` 发送验证码。 |
| PPTX 对象分离 | Windows 可使用 PowerPoint 和 `pywin32`，也可配置 `LAYER_EXPORT_SERVICE_URL` 与 `LAYER_EXPORT_SERVICE_TOKEN` 调用独立转换节点。页面渲染可回退到 LibreOffice 或结构化预览。 |
| 缓存和对象存储 | 按部署需要配置 `REDIS_*` 或 `OBS_*`。 |

生产环境可用 Docker Compose 构建和启动服务。准备好 `.env` 中的部署配置后，从仓库根运行以下命令，默认访问 [本机容器入口](http://localhost:8080/)。

```bash
docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
```

容器端口、数据挂载和排障见 [Docker 部署说明](deploy/README.md)。跨平台高保真转换见 [Windows 图层分离服务](deploy/windows-layer-service/README.md)。

## 开发与验证

前端使用 React、TypeScript 和 Vite，后端使用 FastAPI、Pydantic 和 SQLAlchemy。课件场景、实验积木和离线播放器位于前端，文件解析、分享存储和部分数学计算及验证位于后端。

| 目录 | 内容 |
| --- | --- |
| `frontend/` | 网页应用、课件编辑器、定象坊画布、离线播放器和 Playwright 用例。 |
| `backend/` | API、文档转换、AI 适配、计算与校验、存储和导出。 |
| [`contracts/`](contracts/README.md) | 前后端共享的交互规范和 JSON Schema。 |
| `fixtures/`、`verify/` | 示例数据、测试样本和评测脚本。 |
| [`deploy/`](deploy/README.md) | Docker Compose、Nginx 和 Windows 转换服务。 |

从仓库根运行前端检查和构建。生产构建会生成在线前端和用于 HTML 导出的离线运行时。

```powershell
npm --prefix frontend test
npm --prefix frontend run typecheck
npm --prefix frontend run build
```

后端测试在 `backend/` 目录运行。

```powershell
Set-Location backend
py -3.11 -m pytest -q
```

浏览器测试通过 `npm run test:ppt-ai:e2e` 运行。浏览器安装、服务配置与用例所需的材料见 [Playwright 验收说明](frontend/e2e/README.md)。
