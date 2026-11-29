# 个人主页（`/space`）按钮 UI 风格 A「轻盈雅致胶囊风」重塑实施方案

> **目标读者**：后续执行开发的工程师或 Agent  
> **适用代码库**：`e:\代码\ICT`（前端 React + TypeScript + Vite）  
> **核心目标**：将个人主页（含「个人主页」展厅与「资料与偏好设置」标签页及配套弹窗）的所有按钮、分段切换器（Tab）与文字操作入口，统一重塑为 **风格 A——轻盈雅致胶囊风（`999px` 全胶囊 + 暖纸高光白底 + 精致线性 SVG 图标 + 细腻微动效）**，使其与 18px 大圆角 Bento 展厅卡片视觉高度和谐，告别偏方、平涂、图标杂乱的后台表单感。

---

## 一、设计语言规范（风格 A · 轻盈雅致胶囊风）

### 1.1 尺寸与圆角基准
| 级别 | 高度 | 左右内边距 | 字号 / 字重 | 圆角 | 适用场景 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **常规胶囊（`.btn`）** | `38px` | `18px` | `13.5px / 600` | `999px` | 访客登录/注册、弹窗主确认、空态主行动 |
| **紧凑胶囊（`.btnSm`）** | `34px` | `14px` | `12.5px / 600` | `999px` | 卡片头部与底部所有常规操作按钮 |
| **分段切换器（`.schemeTabs`）** | 外壳 `40px` / 项 `32px` | `16px` | `13px / 600` | `999px` | 页面顶部视图切换、「我的广场」公开/收藏切换 |

### 1.2 三级按钮视觉层级（收敛原 5 种杂乱形态）

1. **一级主胶囊（`.btnPrimary` / `.btnAccent`）—— 每张卡片最多 1 个**
   - **`.btnPrimary`**：深墨纵向微渐变（`linear-gradient(180deg, #1e2422 0%, #121614 100%)`）+ 顶部 `1px` 极淡内高光（`inset 0 1px 0 rgba(255,255,255,0.14)`）+ 轻盈底部投影（`0 4px 12px rgba(18, 22, 20, 0.16)`）；
     - Hover：上浮 `translateY(-1px)`，平滑转向品牌深靛蓝（`linear-gradient(180deg, #1b2c78 0%, #111b5e 100%)`），投影加深为 `0 6px 16px rgba(17, 27, 94, 0.24)`。
   - **`.btnAccent`**（保存修改等强调提交）：朱砂暖红微渐变（`linear-gradient(180deg, #c64d29 0%, #a93b1c 100%)`）+ 暖色投影，Hover 微浮起提亮。
2. **二级暖纸白胶囊（`.btnGhost` 与 `.btnSoft` 统一收敛）—— 淘汰发灰发闷的无框补丁感**
   - **`.btnGhost`**：暖纸纯白渐变（`linear-gradient(180deg, #fffefb 0%, #faf6ee 100%)`）+ 细腻描边（`1px solid rgba(24, 28, 25, 0.14)`）+ 顶部内高光（`inset 0 1px 0 rgba(255,255,255,0.92)`）+ 极轻投影（`0 1px 3px rgba(24, 22, 16, 0.05)`）；
     - Hover：纯白提亮 `#ffffff`，描边加深至 `rgba(24, 28, 25, 0.28)`，微浮起 `translateY(-1px)`，投影 `0 4px 12px rgba(24, 22, 16, 0.08)`。
   - **`.btnSoft`**：从原来的无框灰块升级为 **轻暖纸胶囊**（背景 `rgba(244, 239, 229, 0.78)` + 淡边框 `1px solid rgba(24, 28, 25, 0.09)`），Hover 转为暖白浮起态，不再显得发闷。
3. **语义反馈胶囊（`.btnDangerGhost` / `.btnSuccess`）与轻胶囊链接（`.textLink`）**
   - **`.btnDangerGhost`**：透明/极淡暖红底 + `rgba(184, 68, 35, 0.28)` 描边，Hover 浅朱砂底 `#fbeae4` 并加深边框。
   - **`.btnSuccess`**（新增，用于「复制链接 → ✓ 已复制」原地反馈）：浅松石绿底 `#e6f5f1` + `rgba(17, 111, 104, 0.3)` 描边 + `#0e5d57` 文字。
   - **`.textLink`**：增加轻盈胶囊内边距（`padding: 4px 10px; border-radius: 999px`），默认清爽靛蓝字，Hover 浮现柔和浅靛蓝底 `rgba(28, 46, 203, 0.08)`（替代生硬下划线）。
4. **全局按压触感与无障碍**
   - 所有 `.btn:active:not(:disabled)` 增加 `transform: translateY(0) scale(0.98)` 触感回弹；
   - 所有交互按钮保留 `:focus-visible { outline: 2px solid var(--space-indigo); outline-offset: 2px; }`；
   - 在 `@media (prefers-reduced-motion: reduce)` 下关闭 `transform` 位移。

---

## 二、新建极简线性 SVG 图标模块

新增文件 **`frontend/src/pages/space/SpaceIcons.tsx`**，彻底替代当前按钮里粗细不均、基线跳动的 Unicode 字符（`✎`、`↓`、`↑`、`↗`）。

**统一规格**：`width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"`，并附加 `className={styles.btnIcon}`（`flex: none; display: block;`）。

需要提供的 9 个轻量图标组件：
1. `IconEdit`：细线条铅笔（用于「编辑资料」）
2. `IconPosterCard`：名片矩形 + 内部横线（用于「名片」）
3. `IconPin`：精致图钉（用于「管理置顶」）
4. `IconArrowUpRight`：右上外链箭头（用于「去画布使用」「打开沙盘」「打开通文册」「公开主页」）
5. `IconDownload`：向下导出箭头 + 托盘（用于「导出积木」）
6. `IconUpload`：向上导入箭头 + 托盘（用于「导入工程」）
7. `IconCopy`：双叠纸片（用于「复制链接」）
8. `IconCheck`：简洁对勾（用于复制成功态「已复制」）
9. `IconPlus`：细线条加号（用于空态「新建课件」「新建沙盘画布」）

---

## 三、CSS 样式重塑规格（`frontend/src/pages/SpacePage.module.css`）

### 3.1 分段切换器（`.schemeTabs`）升级为凹槽暖纸胶囊
替换原第 70–103 行：
```css
.schemeTabs {
  display: inline-flex;
  align-items: center;
  padding: 4px;
  border-radius: 999px;
  background: rgba(236, 230, 217, 0.72);
  border: 1px solid rgba(24, 28, 25, 0.08);
  box-shadow: inset 0 1px 2px rgba(24, 22, 16, 0.06);
  gap: 3px;
}
.schemeTabs button {
  border: 0;
  background: transparent;
  height: 32px;
  padding: 0 16px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  color: var(--space-muted);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: color 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease, transform 0.14s ease;
}
.schemeTabs button:hover {
  color: var(--space-ink-950);
}
.schemeTabs .tabActive {
  background: #fffefb;
  color: var(--space-ink-950);
  box-shadow: 0 2px 8px rgba(24, 22, 16, 0.09), 0 1px 2px rgba(24, 22, 16, 0.05);
}
```
在「我的广场」内部可以叠加一个更紧凑的修饰类 `.schemeTabsSm`（`button { height: 28px; padding: 0 13px; font-size: 12px; }`），让主次分段器层次分明。

### 3.2 胶囊按钮体系（`.btn` 全家桶）
替换原第 108–145 行：
```css
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 38px;
  padding: 0 18px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  line-height: 1;
  transition: transform 0.16s ease, box-shadow 0.16s ease, background 0.16s ease, border-color 0.16s ease, color 0.16s ease;
  white-space: nowrap;
  text-decoration: none;
  box-sizing: border-box;
}
.btn:active:not(:disabled) {
  transform: translateY(0) scale(0.98);
}
.btnIcon {
  width: 14px;
  height: 14px;
  flex: none;
  display: block;
}
.btnSm {
  height: 34px;
  padding: 0 14px;
  font-size: 12.5px;
  gap: 5px;
}

.btnPrimary {
  background: linear-gradient(180deg, #1f2523 0%, #121614 100%);
  color: #fffdf8;
  border-color: rgba(18, 22, 20, 0.9);
  box-shadow: 0 4px 12px rgba(18, 22, 20, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.14);
}
.btnPrimary:hover:not(:disabled) {
  transform: translateY(-1px);
  background: linear-gradient(180deg, #1d2e7d 0%, #111b5e 100%);
  border-color: #111b5e;
  color: #fffdf8;
  box-shadow: 0 6px 16px rgba(17, 27, 94, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.18);
}

.btnAccent {
  background: linear-gradient(180deg, #c74f2b 0%, #a63a1b 100%);
  color: #fffdf8;
  border-color: #9e3518;
  box-shadow: 0 4px 12px rgba(184, 68, 35, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.18);
}
.btnAccent:hover:not(:disabled) {
  transform: translateY(-1px);
  background: linear-gradient(180deg, #d35630 0%, #b13f1e 100%);
  color: #fffdf8;
  box-shadow: 0 6px 16px rgba(184, 68, 35, 0.3);
}

.btnGhost {
  background: linear-gradient(180deg, #fffefb 0%, #faf6ee 100%);
  border-color: rgba(24, 28, 25, 0.14);
  color: var(--space-ink-950);
  box-shadow: 0 1px 3px rgba(24, 22, 16, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.92);
}
.btnGhost:hover:not(:disabled) {
  transform: translateY(-1px);
  background: #ffffff;
  border-color: rgba(24, 28, 25, 0.28);
  color: var(--space-ink-950);
  box-shadow: 0 4px 12px rgba(24, 22, 16, 0.08);
}

.btnSoft {
  background: rgba(244, 239, 229, 0.78);
  border-color: rgba(24, 28, 25, 0.09);
  color: var(--space-ink-700);
}
.btnSoft:hover:not(:disabled) {
  transform: translateY(-1px);
  background: #fffefb;
  border-color: rgba(24, 28, 25, 0.2);
  color: var(--space-ink-950);
  box-shadow: 0 3px 10px rgba(24, 22, 16, 0.06);
}

.btnDangerGhost {
  background: rgba(255, 253, 248, 0.75);
  border-color: rgba(184, 68, 35, 0.28);
  color: #a33219;
}
.btnDangerGhost:hover:not(:disabled) {
  transform: translateY(-1px);
  background: #fbeae4;
  border-color: rgba(184, 68, 35, 0.45);
  color: #8f2912;
}

.btnSuccess {
  background: #e6f5f1;
  border-color: rgba(17, 111, 104, 0.32);
  color: #0e5d57;
}

.textLink {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 11px;
  margin-right: -6px;
  border-radius: 999px;
  color: var(--space-indigo);
  font-size: 12.5px;
  font-weight: 600;
  text-decoration: none;
  background: transparent;
  border: 0;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.textLink:hover {
  background: rgba(28, 46, 203, 0.08);
  text-decoration: none;
}
```

### 3.3 「数据与备份」等宽双列布局
替换原 `.assetActions`（约第 672 行）：
```css
.assetActions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.assetActions .btn {
  width: 100%;
  padding-inline: 12px;
}
```

---

## 四、逐组件按钮文案、图标与微交互改造清单

### 4.1 创作者名片卡（`frontend/src/pages/space/SpaceCreatorCard.tsx`）
- **位置**：第 189–198 行（头像右侧操作组）。
- **改动**：
  - `名片图`（`.btnGhost`）→ `<IconPosterCard /> 名片`（`title="生成创作者高清名片海报"`）；
  - `✎ 编辑资料`（`.btnPrimary`）→ `<IconEdit /> 编辑资料`；
  - 访客态 `登录管理资料` / `免费注册` 保持 `.btnPrimary` / `.btnGhost`，自动继承 `38px` 胶囊样式。

### 4.2 置顶代表作展柜（`frontend/src/pages/space/SpaceShowcaseHero.tsx`）
- **位置**：空态（第 159–166 行）与有置顶态（第 183–217 行）。
- **改动**：
  - 顶部 `管理置顶`：由 `.btnSoft` 统一改为 **`.btnGhost`**，配 `<IconPin /> 管理置顶`；
  - 底部主行动按钮（`去画布使用` / `打开沙盘` / `打开通文册`）：去掉尾部的 Unicode `↗`，改为文字 + `<IconArrowUpRight />`；
  - 空态按钮：`＋ 新建课件` / `＋ 新建沙盘画布` 改为 `<IconPlus /> 新建课件` / `<IconPlus /> 新建沙盘画布`。

### 4.3 个人主页主容器（`frontend/src/pages/SpacePage.tsx`）
- **「全站偏好」卡（约第 468 行）**：`去调整 →` 保持 `.textLink`，自动获得胶囊悬停态（可配 `<IconArrowUpRight />` 或轻箭头）。
- **「数据与备份」卡（第 657–673 行）**：
  - `↓ 导出积木备份 (.json)` → `<IconDownload /> 导出积木`（`title="导出本机自定义积木备份 (.json)"`）；
  - `↑ 导入工程 / HTML` → `<IconUpload /> 导入工程`（`title="导入 .xsproj 工程包或 HTML 课件"`）；
  - 外层 `.assetActions` 改为等宽双列网格，两个胶囊按钮左右严格齐平。
- **设置页底部悬浮保存条（约第 752–762 行）**：检查 `.saveBarReset` 与 `.btnAccent` 保证均为 `999px` 胶囊且高度一致（`34px`），并确保 `.saveBar` 外框圆角协调（如 `999px` 或 `16px`）。

### 4.4 「我的广场」卡片（`frontend/src/pages/space/SpacePublicWorks.tsx`）
- **位置**：第 26–68 行。
- **改动**：
  - 内部分段器添加 `${styles.schemeTabs} ${styles.schemeTabsSm}`，与页面顶部主分段器形成层级区分；
  - `打开公开主页 ↗`：改为 `.btnGhost` + `公开主页 <IconArrowUpRight />`；
  - `复制主页链接`：改为 `<IconCopy /> 复制链接`，并新增 `copied` 布尔态（`1800ms` 自动复位，清理 timer）：
    - 复制成功时按钮原地切换为 `${styles.btn} ${styles.btnSm} ${styles.btnSuccess}` 并显示 `<IconCheck /> 已复制`；
    - 仅在复制失败时才展示错误提示，**不再在成功时额外插入一行文字把卡片内容顶跳**（可保留 `sr-only` / `visually-hidden` 的 `role="status"` 无障碍播报）。

### 4.5 设置面板与弹窗（`SpaceSettingsPanel.tsx` & `SpaceModals.tsx`）
- 两处文件已全部复用 `SpacePage.module.css` 的 `.btn` / `.btnSm` / `.btnPrimary` / `.btnGhost` / `.btnSoft` / `.btnDangerGhost`，自动获得风格 A 全胶囊外观；
- 核对 `SpaceSettingsPanel.tsx` 中「更换头像」「恢复默认头像」「退出登录」与 `SpaceModals.tsx` 中「下载高清 PNG 名片」「确认保存置顶」「取消/关闭」无样式覆盖冲突或内联 `border-radius` 硬编码。

---

## 五、涉及文件修改矩阵

| 序号 | 文件路径 | 改动类型 | 改动摘要 |
| :---: | :--- | :---: | :--- |
| 1 | `frontend/src/pages/space/SpaceIcons.tsx` | **新建** | 9 个 `14px` 统一线宽的极简线性 SVG 图标组件 |
| 2 | `frontend/src/pages/SpacePage.module.css` | 修改 | 重构 `.btn*` 全胶囊体系、`.schemeTabs` 凹槽暖纸分段器、`.textLink`、`.btnSuccess`、`.assetActions` 等宽双列及 `prefers-reduced-motion` 规则 |
| 3 | `frontend/src/pages/space/SpaceCreatorCard.tsx` | 修改 | 接入 `IconPosterCard` / `IconEdit`，精简「名片」文案 |
| 4 | `frontend/src/pages/space/SpaceShowcaseHero.tsx` | 修改 | 接入 `IconPin` / `IconArrowUpRight` / `IconPlus`，统一「管理置顶」为 `.btnGhost` |
| 5 | `frontend/src/pages/SpacePage.tsx` | 修改 | 「数据与备份」精简为等宽双列「导出积木 / 导入工程」并接入 `IconDownload` / `IconUpload` |
| 6 | `frontend/src/pages/space/SpacePublicWorks.tsx` | 修改 | 分段器降阶为 `.schemeTabsSm`；接入 `IconArrowUpRight` / `IconCopy` / `IconCheck`；实现「已复制」按钮原地绿态反馈不顶跳布局 |
| 7 | `frontend/src/pages/space/SpaceSettingsPanel.tsx`、`SpaceModals.tsx` | 核查微调 | 确认无残余硬编码圆角覆盖，保证全胶囊风格前后页完全统一 |

---

## 六、验证与验收标准

### 6.1 自动化校验
- `cd e:\代码\ICT\frontend; npm run typecheck`（0 errors）
- `node --test "src/pages/space/spaceItems.test.ts"`（全部通过）
- `npx vite build`（生产构建通过）

### 6.2 浏览器视觉与交互核验（`http://localhost:5173/space` 与 `/space?tab=settings`）
1. **胶囊形态统一**：页面顶部 Tab、创作者名片卡（名片 / 编辑资料）、置顶代表作（管理置顶 / 去画布使用）、数据与备份（导出积木 / 导入工程）、我的广场（公开作品/收藏 Tab + 公开主页 + 复制链接）、以及设置页与名片弹窗内所有按钮均为精致 `999px` 胶囊，无 `7px` 小方框残留。
2. **图标基线整齐**：所有图标均为 `14px` 线性 SVG，与中文文案严格水平居中对齐，无 Unicode 粗细不均现象。
3. **等宽与不顶跳**：
   - 「数据与备份」两个按钮严格 50%/50% 等宽对齐，无换行截断；
   - 点击「复制链接」后按钮原地变为翠绿 `✓ 已复制`（约 1.8s 复原），下方作品区不发生垂直抖动。
4. **多分辨率适配**：
   - `1440×900` 桌面端与 `390×844` 移动端均无按钮挤压、文字溢出或横向滚动条；
   - 悬停有柔和浮起与墨黑→深靛蓝渐变过渡，点击有轻微按压回弹，键盘 Tab 聚焦环清晰可见。
