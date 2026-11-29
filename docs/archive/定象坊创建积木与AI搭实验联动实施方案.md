# 定象坊「创建积木」与「AI 搭实验」深度联动实施方案

> **目标读者**：后续执行开发的工程师或 Agent  
> **适用代码库**：`e:\代码\ICT`（前端 React + TypeScript + Vite，后端 FastAPI + Python）  
> **核心目标**：打通 **「＋ 创建积木（`BlockCreatorModal`）」** 与 **「✨ AI 搭实验（`AiComposeModal`）」** 两条独立链路，形成 **「优先复用内置与个人积木 → 缺块自动现造并沙箱校验 → 自动连线排版成实验 → 沉淀回个人蓝图库」** 的完整闭环，使定象坊突破内置 6 学科限制，真正支持**任意学科一句话搭出可拆线、可改造的积木连线实验**。

---

## 一、现状诊断与设计原则

### 1.1 当前两条链路的割裂点

| 维度 | ＋ 创建积木（`BlockCreatorModal`） | ✨ AI 搭实验（`AiComposeModal`） |
| :--- | :--- | :--- |
| 核心引擎 | `backend/app/workshop/ai_rule.py::generate_ai_rule` | `backend/app/workshop/ai_rule.py::compose_workshop_canvas` |
| 学科覆盖 | **不限学科**（纯 JS 沙箱 + 6 种 2D 通用视图） | **仅限内置 `NODE_DEFS` 目录**（`aiCompose.ts` 显式排除了 `aiRuleBlock` / `composite`） |
| 复用个人库 | 可保存到「我的积木库」（`customBlocks`），但搭实验看不见 | 无法调用用户已保存的自定义积木与复合积木 |
| 产物形态 | 单块孤立积木，需用户手动加滑杆、手动连下游视图 | 多块内置积木 + 连线，但遇到冷门/跨学科需求只能硬凑或失败 |

### 1.2 四条核心设计原则

1. **坚守「积木连线」心智，绝不退化成单块黑盒**：跨学科编排时，能用内置真内核积木的（如 `slider`、`timeSource`、`functionSource`、`curveView`、`tableView`、`scalarView` 等）优先复用内置积木，仅把内置库确实没有的核心学科模型铸造为 `1~2` 块 `aiRuleBlock`，保留上游输入口与下游观测口。
2. **复用优先于现造**：编排优先级严格遵循 **内置真内核积木 > 我的积木库（`customBlocks`） > 现场铸造 `aiRuleBlock`**，兼顾精度、速度与用户资产复用。
3. **沙箱前置校验 + 单步可撤销**：任何自动铸造的 `aiRuleBlock` 在落位画布前必须在前端沙箱（`verifyAiRulePayload`）通过试跑验证；整套实验应用到画布纳入单步 Undo，一键可撤回。
4. **向后兼容与优雅降级**：所有协议字段均为向后兼容的可选扩展；现造单块失败时不破坏已有画布，支持单块重试或转入「创建积木」手工微调。

---

## 二、总体架构与联动闭环

```mermaid
flowchart LR
    U["用户输入实验需求\n（任意学科 / 跨学科）"] --> P1["阶段 1：混合编排\ncompose_workshop_canvas"]
    C1["内置积木目录\nNODE_DEFS"] --> P1
    C2["个人蓝图库\ncustomBlocks\n(aiRule + composite)"] --> P1
    C3["画布已有节点\nexisting_nodes"] --> P1

    P1 -->|"纯内置 / 复用自建"| APPLY["applyComposePlan\n端口校验 + 环路拦截 + 拓扑排版"]
    P1 -->|"含 aiRuleBlock 占位\n(rule_spec + 端口契约)"| P2["阶段 2：并发自动铸造\ngenerate_ai_rule"]
    P2 --> V["前端沙箱试跑自检\nverifyAiRulePayload"]
    V -->|"失败（最多自动重试 1 次）"| P2
    V -->|"通过"| APPLY

    APPLY --> BOARD["落位画布 + 自动 fitAll\n（单步 Undo）"]
    BOARD -->|"可选勾选沉淀"| SAVE["写入我的积木库\nlocalStorage + 云端蓝图同步"]
    SAVE -.-> C2

    MAKER["＋ 创建积木\nBlockCreatorModal"] -->|"插入并自动配线成实验"| WIRE["轻量配线 / wire_existing"]
    WIRE --> BOARD
```

整体分为 **三个独立可验收的联动模块**：
- **模块 A（层次一）**：「AI 搭实验」接入「我的积木库」（`customBlocks`）
- **模块 B（层次二）**：「缺块即造（Plan → Forge → Wire）」跨学科混合编排
- **模块 C（层次三）**：反向入口打通（造完积木一键配线成实验 + 断路智能桥接）

---

## 三、模块 A：让「AI 搭实验」看见并复用「我的积木库」

### 3.1 协议设计

在 `ComposeCatalogItem` 中引入统一的自定义类型命名空间 `custom:<blockId>`：

```ts
// frontend/src/canvas/aiCompose.ts
export interface ComposeCatalogItem {
  type: string; // 内置 NodeType，或 "custom:<blockId>"
  title: string;
  badge: string;
  source?: 'builtin' | 'custom'; // 新增：便于 Prompt 引导与预览区分
  summary?: string;              // 新增：自建积木一句话用途说明（<= 80 字）
  inputs: Array<{ id: string; label: string; kind?: string }>;
  outputs: Array<{ id: string; label: string; kind?: string }>;
}
```

### 3.2 端口提取规则（兼容 `aiRule` 与 `composite`）

新增纯函数 `buildCustomCatalogItems(customBlocks: readonly CustomBlockRecord[]): ComposeCatalogItem[]`（放在 `frontend/src/canvas/aiCompose.ts`）：
- **对于 `kind === 'aiRule'`**：
  - 调用 `parseAiRulePayload(record.payload)` 解析出载荷，再调用 `aiRulePorts(payload, 'in')` / `aiRulePorts(payload, 'out')`（复用 `aiRulePorts.ts` 现有端口逻辑）得到精确 `inputs` / `outputs`。
  - `badge` 标记为 `'自建规则'`，`summary` 取 `record.summary || payload.summary`。
- **对于 `kind === 'composite'`（或未写 `kind` 的旧复合积木）**：
  - 从 `record.sub.ports` 按 `dir === 'in' | 'out'` 提取端口，保留 `id`、`label`、`kind`。
  - `badge` 标记为 `'自建封装'`，`summary` 取 `record.summary`。
- **数量上限**：最多取最近 `20` 个自定义积木附加在内置目录之后，总目录上限放宽至 `130` 条。

### 3.3 前后端修改点

1. **前端 `frontend/src/canvas/aiCompose.ts`**：
   - `buildComposeCatalog(defs, customBlocks = [])`：合并内置目录与 `buildCustomCatalogItems(customBlocks)`。
   - `applyComposePlan(...)` 新增可选参数 `options?: { customBlocks?: readonly CustomBlockRecord[]; forgedPayloads?: ReadonlyMap<string, AiRuleBlockPayload> }`：
     - 当 `spec.type.startsWith('custom:')` 时，按 `blockId = spec.type.slice(7)` 查找 `customBlocks` 并调用 `instantiateCustomBlock(block, baseX, baseY)`（从 `customBlocks.ts` 引入），再合并 `spec.params`（仅限已有有限数值键）。
2. **前端 `frontend/src/canvas/AiComposeModal.tsx` & `frontend/src/pages/CanvasPage.tsx`**：
   - `CanvasPage.tsx` 将现有 `customBlocks` 传给 `<AiComposeModal customBlocks={customBlocks} ... />`。
   - 预览弹窗中对 `custom:` 节点显示蓝色徽标「复用我的积木」。
3. **后端 `backend/app/workshop/ai_rule.py` & `backend/app/api/routes_workshop.py`**：
   - `normalize_compose_plan` 中 `node_type = _text(item.get("type"), 80)`（原为 48，放大至 80 以容纳 `custom:<id>`）。
   - `COMPOSE_SYSTEM_PROMPT` 补充说明：`catalog` 中 `source="custom"` 为用户自建积木；当用户提到「用我的某某积木」或该自建积木高度匹配需求时，优先直接选用其精确 `type`（`custom:...`）。

---

## 四、模块 B：「缺块即造（Plan → Forge → Wire）」跨学科混合编排

### 4.1 扩展编排计划 Schema（向后兼容）

允许 `add_nodes` 中的节点使用 `type: "aiRuleBlock"` 并携带结构化铸造规格 `rule_spec`：

```ts
// frontend/src/canvas/aiCompose.ts
export interface ComposeRuleSpec {
  prompt: string;                // 给 generate_ai_rule 的核心计算与可视化需求描述（<= 600 字）
  title: string;                 // 积木中文标题（<= 32 字）
  summary?: string;              // 一句话功能说明（<= 120 字）
  preferredView: AiRulePreferredView; // 'auto'|'shapes'|'grid'|'chart'|'graph'|'timeline'|'table'
  inputs: AiRuleInputPort[];     // 必须声明的输入端口（最多 4 个）
  outputs: AiRuleOutputPort[];   // 必须声明的输出端口（最多 4 个，kind 仅限 scalar|series|customFrames）
  controls_hint?: string[];      // 建议生成的内部参数控件说明（如 ["初始浓度(0.1~2)", "反应速率常数k"]）
}

export interface ComposePlanNode {
  ref: string;
  type: string;                  // 内置 NodeType | "custom:<id>" | "aiRuleBlock"
  label?: string;
  params?: Record<string, number>;
  text?: string;
  rule_spec?: ComposeRuleSpec;   // 仅当 type === "aiRuleBlock" 时有效
}
```

### 4.2 后端 Prompt 与校验改造（`backend/app/workshop/ai_rule.py`）

1. **升级 `COMPOSE_SYSTEM_PROMPT`**（约增补 6 条约束）：
   - 明确策略：**能用内置真内核积木或用户 `custom:` 积木直接表达的学科（如微积分、线代、力学、408、深度学习、办公决策），优先使用目录积木，不要滥造 `aiRuleBlock`。**
   - 当用户需求**超出目录覆盖范围**（如化学反应动力学、生物种群/遗传、电路/光学仿真、金融期权、声波合成、博弈论等）时：
     - 允许在 `add_nodes` 中加入 **`1~2` 个** `type: "aiRuleBlock"` 节点作为核心计算/可视化模块，并配全 `rule_spec`；
     - 必须同时搭配目录中的通用源/视图积木（如 `slider` 驱动 `rule_spec.inputs` 中的 `scalar` 端口，下游用 `curveView`/`tableView` 等接 `rule_spec.outputs`），构成真正可拆线的多积木实验！
   - 硬限制：单次编排最多包含 **`MAX_FORGE_NODES = 2`** 个 `aiRuleBlock`；其 `wires` 中使用的 `fromPort` / `toPort` 必须严格来自 `rule_spec.outputs` / `rule_spec.inputs`。
2. **升级 `normalize_compose_plan`**：
   - 增加 `allow_forge: bool = True` 参数。
   - 当 `node_type == "aiRuleBlock"` 且 `allow_forge` 且已收集铸造数 `< 2` 时：
     - 校验并清洗 `rule_spec`（`prompt` 非空、`title` 非空、`preferredView` 落在 `VIEWS` 内、`inputs` 与 `outputs` 复用 `_text`/`KEY_RE`/`ALLOWED_INPUT_KINDS`/`ALLOWED_OUTPUT_KINDS` 清洗）。
     - 若 `rule_spec.outputs` 为空，自动兜底补一个 `{"id": "out", "label": "核心数值", "kind": "scalar"}`，保证下游总可连线。
   - 同步校验 `wires` 指向 `aiRuleBlock` 的端口 id，确保与 `rule_spec` 一致。
3. **增强 `generate_ai_rule` 支持强端口契约**：
   - 在 `AiRuleRequest`（`routes_workshop.py`）和 `generate_ai_rule`（`ai_rule.py`）中增加可选字段 `port_contract?: { inputs?: [...], outputs?: [...], preferredView?: str, controls_hint?: list[str] }`。
   - 当 `port_contract` 非空时，拼入发给 LLM 的 `context`，并在 `SYSTEM_PROMPT` 加一条：
     > 若提供 `port_contract`，返回的 JSON 必须严格原样保留其中的 `inputs` 和 `outputs` 端口 id 与 kind，且 `run()` 中必须通过 `inputs[id]` 消费对应输入、并将结果写入 `data.outputs[id]`（同时将首个标量写入 `data.value`）。
   - **硬后置兜底**：在 `normalize_rule_payload`（或前端铸造层）若模型漏写了 `inputs`/`outputs` 字段，以 `port_contract` 补齐声明，保证连线端口绝不悬空。

### 4.3 前端两阶段铸造引擎（新增 `frontend/src/canvas/aiComposeForge.ts`）

抽离独立的纯编排执行模块，避免 `AiComposeModal.tsx` 臃肿：

```ts
export interface ForgeNodeState {
  ref: string;
  title: string;
  status: 'pending' | 'forging' | 'verifying' | 'ready' | 'error';
  payload?: AiRuleBlockPayload;
  error?: string;
  attempts: number;
}

export async function forgeComposeRuleNodes(
  plan: AiComposePlan,
  options: {
    signal?: AbortSignal;
    onProgress?: (states: Record<string, ForgeNodeState>) => void;
  },
): Promise<{
  forgedPayloads: Map<string, AiRuleBlockPayload>;
  states: Record<string, ForgeNodeState>;
}>
```

**单块铸造与自愈流程（每个 `aiRuleBlock` 并发执行，最多 2 个）**：
1. 构造 `upstream_hints`：从 `plan.wires` 反查哪些上游节点会连到本节点的哪个 `input.id`，生成人类可读提示（如 `"输入口 conc (scalar) 来自 滑杆「初始浓度」"`）。
2. 调用 `generateAiRuleBlock({ prompt: rule_spec.prompt, upstream_hints, port_contract: ... })`。
3. 拿到 `payload` 后，立即在前端沙箱执行 `verifyAiRulePayload(payload, sampleParams, sampleText)`（复用 `AiRuleBlockNode.tsx` 现有沙箱试跑函数）：
   - 检查无语法/运行时错误、无超时、产出有效 `frames`；
   - 检查 `data.outputs` 是否包含 `rule_spec.outputs` 声明的关键键（若缺失仅给警告或触发重试）。
4. 若第 1 次失败，把具体错误信息作为 `last_error` + `current_payload` 自动重试 **1 次**。
5. 若重试仍失败，状态置为 `'error'` 并保留错误原因，不中断其他正常节点。

### 4.4 `applyComposePlan` 落位增强（`frontend/src/canvas/aiCompose.ts`）

- 当 `spec.type === 'aiRuleBlock'` 时：
  - 从 `options.forgedPayloads?.get(spec.ref)` 取出已铸造并通过验证的 `payload`；
  - 若不存在（铸造失败且用户选择跳过），则忽略该节点并自动跳过关联连线（计入 `skippedWireCount`）；
  - 若存在，创建 `type: 'aiRuleBlock'` 节点：
    - `payload: serializeAiRulePayload(forgedPayload)`
    - `params: { ...defaultAiRuleParams(forgedPayload), ...(spec.params ?? {}) }`
    - `text: spec.text ?? forgedPayload.defaultText ?? ''`
    - 适当设定初始宽度 `w: 360`（避免拓扑排版时过窄挤压视图）。
- **拓扑排布间距优化**：在 `applyComposePlan` 第 245 行，根据列中节点实际最大宽度动态计算下一列 `x`（如 `aiRuleBlock` 宽 `380px`，列间隔 `80px`），防止宽积木横向重叠。

### 4.5 `AiComposeModal.tsx` UI 体验升级

1. **两阶段可视化进度条**：
   - `阶段 1/2：正在分析需求并规划积木拓扑…`
   - `阶段 2/2：检测到 1 块内置库未覆盖的专属积木，正在自动铸造并沙箱校验…`
   - 提供「取消」按钮（触发 `AbortController`）。
2. **结构化方案预览卡**：
   - 分区标签展示节点来源：
     - `内置真内核`（灰色标签）
     - `复用我的积木`（钴蓝标签）
     - `✨ 本次 AI 现造`（朱砂/珊瑚色标签，可展开查看 `summary`、`verificationNote` 与已通过沙箱校验的绿色对勾；若某块铸造失败，显示「重试这块」或「打开创建积木手动微调」按钮）。
   - 当方案包含至少 1 块现造积木时，在底部操作栏提供默认勾选的复选框：**`☑ 同时将本次现造积木收入「我的积木库」`**（应用时调用 `saveCustomAiRuleBlock` + `syncBlockToCloud`）。
3. **补充跨学科示例提示词**：
   - 在 `COMPOSE_EXAMPLES` 中新增 2 个跨学科示例，直接向评委和用户展示破界能力：
     - `化学滴定 pH 曲线`：「搭一个强碱滴定弱酸的 pH 滴定曲线实验，用滑杆调节酸浓度和 Ka，连接曲线视图观察等当点突跃」
     - `生态捕食者-猎物`：「搭一个生态学 Lotka-Volterra 兔狐种群波动实验，用滑杆调繁殖率与捕食率并观察种群曲线」

---

## 五、模块 C：双向入口打通（造完即搭 + 断路智能桥接）

### 5.1 C1：「创建积木」造完后一键配线成实验

**用户痛点**：在「＋ 创建积木」里辛辛苦苦造好一块跨学科积木，插进画布后只有孤零零的一张卡片，还要自己手动找滑杆、找视图、一根根拖线。

**交互与实现方案**：
1. **`BlockCreatorModal.tsx` 底部动作栏升级**：
   - 原按钮：`插入画布`
   - 新增次主按钮（当已通过沙箱验证且不是 `upstreamContext` 拖线补块模式时显示）：**`✨ 插入并自动配成实验`**。
   - 新增回调属性 `onInsertAndCompose?: (payload, draftParams, text, saveToLibrary) => void`。
2. **零等待确定性快速配线（`buildStarterExperimentForRule` 纯函数，放在 `frontend/src/canvas/aiCompose.ts`）**：
   - **不需要再等一次大模型调用！** 直接根据刚造好的 `AiRuleBlockPayload` 的端口与参数，毫秒级生成一套干净的「滑杆 → 现造积木 → 视图」实验：
     - **左侧补源**：
       - 若 `payload.inputs` 包含 `scalar` 端口，为前 `1~2` 个 `scalar` 输入口各生成 1 块 `slider`（复用同名 `control` 的 `label`/`min`/`max`/`step`/`value`）并连线；
       - 若 `payload.inputs` 为空但 `payload.controls` 有数值型控件且未绑定，可选保持内部滑杆或仅配下游视图。
     - **右侧补视图**：
       - 遍历 `payload.outputs`（最多 2 路）：
         - `kind === 'series'` → 自动在右侧添加 `curveView`（曲线仪）并连线；
         - `kind === 'scalar'` → 自动在右侧添加 `scalarView` / 数值读数或 `tableView` 并连线（选用 `NODE_DEFS` 中端口兼容的内置视图）；
       - 若 `payload.outputs` 未显式声明，根据 `payload.data` / 默认 `out`（`scalar`）和 `frames`（`customFrames`）按需补 1 块观测视图或仅置中排布。
     - **布局与视口**：三列左→中→右排布（水平间距 `380px`），插入后自动触发 `fitAll()` 居中全览，并在顶部显示通知：`已插入「xxx」并自动配好 N 块关联积木与 M 条连线（支持 Ctrl+Z 撤销）`。

### 5.2 C2：「AI 搭实验（`wire_existing`）」支持跨类型断路桥接

- 在 `wire_existing` 模式下，同样把 `allow_forge: true`（上限 `1` 块）传给后端；
- 在 `COMPOSE_SYSTEM_PROMPT` 第 5 条补充：
  > 若 `existing_nodes` 中两块积木逻辑上应当相连，但端口 `kind` 互不兼容（例如上游输出 `matrix2` 或 `function`，下游需要 `scalar` 或 `series`），允许在中间规划 **1 块** `type: "aiRuleBlock"` 作为「数据桥接/转换积木」，输入接上游端口、输出接下游端口。
- 复用模块 B 的两阶段铸造流水线，无需重复造轮子。

---

## 六、分阶段实施路线与文件变更矩阵

### Phase 1（基础联动：复用我的积木 + 造完即搭）

| 文件 | 改动摘要 |
| :--- | :--- |
| `frontend/src/canvas/aiCompose.ts` | 扩展 `ComposeCatalogItem`；新增 `buildCustomCatalogItems`、`buildStarterExperimentForRule`；扩展 `applyComposePlan` 支持 `custom:<id>` 实例化 |
| `frontend/src/canvas/AiComposeModal.tsx` | 接收 `customBlocks` 并传入 `buildComposeCatalog` 与 `applyComposePlan`；预览区区分展示「复用我的积木」徽标 |
| `frontend/src/canvas/BlockCreatorModal.tsx` | 新增 `onInsertAndCompose` 属性与「✨ 插入并自动配成实验」按钮 |
| `frontend/src/pages/CanvasPage.tsx` | 将 `customBlocks` 传入 `AiComposeModal`；实现 `insertCreatedBlockAndCompose`（落位 + 写入蓝图库 + `fitAll` + Toast） |
| `backend/app/workshop/ai_rule.py` | 放宽 `node_type` 清洗长度至 `80`；更新 `COMPOSE_SYSTEM_PROMPT` 说明优先复用 `source="custom"` 积木 |
| `frontend/src/canvas/aiCompose.test.ts` | 新增 `custom:<id>` 目录提取、实例化连线与 `buildStarterExperimentForRule` 单测 |

### Phase 2（核心亮点：Plan → Forge → Wire 跨学科混合编排）

| 文件 | 改动摘要 |
| :--- | :--- |
| `backend/app/workshop/ai_rule.py` | 扩展 `COMPOSE_SYSTEM_PROMPT` 允许 `1~2` 块 `aiRuleBlock` + `rule_spec`；`normalize_compose_plan` 增加 `rule_spec` 校验与端口兜底；`generate_ai_rule` 支持 `port_contract` |
| `backend/app/api/routes_workshop.py` | `AiRuleRequest` 新增可选 `port_contract` 字段；`AiComposeRequest` 放行 `allow_forge`（默认 `True`） |
| `frontend/src/api/workshopAi.ts` | 同步 `AiRuleRequest.port_contract` 与 `ComposePlanNode.rule_spec` 类型定义 |
| `frontend/src/canvas/aiComposeForge.ts`（新建） | 实现并发铸造、沙箱试跑自检（`verifyAiRulePayload`）、带 `last_error` 自动重试 1 次、进度回调与 `AbortSignal` 取消 |
| `frontend/src/canvas/aiCompose.ts` | `applyComposePlan` 支持 `forgedPayloads` 实例化 `aiRuleBlock`；按节点实际宽度动态计算列间距防重叠 |
| `frontend/src/canvas/AiComposeModal.tsx` | 接入两阶段进度条、现造积木预览/单块重试/转手工编辑、「同步收入我的积木库」复选框、新增 2 个跨学科示例 |
| `frontend/src/pages/CanvasPage.tsx` | 应用混合方案时，若用户勾选收入蓝图库则自动调用 `saveCustomAiRuleBlock` + `syncBlockToCloud`；应用后自动调用 `fitAll` |

### Phase 3（高级收口：断路智能桥接 + 体验打磨）

| 文件 | 改动摘要 |
| :--- | :--- |
| `backend/app/workshop/ai_rule.py` | `wire_existing` 模式 Prompt 增加「端口类型不兼容时允许插入 1 块桥接 `aiRuleBlock`」规则 |
| `frontend/src/canvas/aiComposeModal.module.css` | 完善两阶段进度条、三类积木来源徽标、现造卡片折叠详情与错误重试按钮样式 |
| `backend/tests/test_ai_rule.py`（或对应测试文件） | 补齐 `normalize_compose_plan` 对 `custom:` 与 `aiRuleBlock/rule_spec` 的后端单元测试 |

---

## 七、风险控制与边界兜底

1. **防耗时过长与滥造积木**：
   - 硬限制单次编排最多铸造 **2 块** `aiRuleBlock`，并采用 `Promise.all` 并发铸造（总耗时约等于单次 `generate_ai_rule`，通常 4~8 秒）。
   - 前端提供实时阶段进度提示与「取消」按钮，避免假死感。
2. **防端口不匹配导致断线**：
   - 阶段 1 `normalize_compose_plan` 校验 `wires` 端口名必须属于 `rule_spec.inputs/outputs`；
   - 阶段 2 `generate_ai_rule` 通过 `port_contract` 强约束 + 后置字段兜底；
   - 阶段 3 `applyComposePlan` 保留现有 `compatiblePorts` 与 `wouldCreateSyncCycle` 双重安全门禁，绝不写入非法连线或同步死循环。
3. **防现造失败阻断整套实验**：
   - 某块 `aiRuleBlock` 重试 1 次仍失败时，弹窗保留已完成的其他积木预览，提供 **「重试该积木」**、**「在创建积木中手动微调」**、**「忽略此块继续应用其余部分」** 三个出口。
4. **无 `LLM_API_KEY` 环境兼容**：
   - Phase 1 的「造完即搭（`buildStarterExperimentForRule`）」与「复用已有我的积木」逻辑均为纯确定性算法，离线/无密钥也能正常工作；AI 编排端点在无密钥时维持清晰的中文提示。

---

## 八、测试与验收标准

### 8.1 自动化测试

1. **前端类型与单元测试**：
   - `cd frontend; npm run typecheck`（0 errors）
   - `node --test "src/canvas/aiCompose.test.ts" "src/canvas/aiRuleBlock.test.ts" "src/canvas/customBlocks.test.ts"`：
     - 用例 1：`buildComposeCatalog` 正确合入 `customBlocks`（含 `aiRule` 与 `composite`）并保留精确端口。
     - 用例 2：`applyComposePlan` 混合实例化内置积木 + `custom:<id>` + 已铸造 `aiRuleBlock`，连线全部合法且无坐标重叠。
     - 用例 3：`forgedPayloads` 缺失某块时优雅跳过，不抛异常。
     - 用例 4：`buildStarterExperimentForRule` 为带 `scalar` 输入与 `series` 输出的新造积木自动配齐左侧滑杆与右侧曲线仪并连好线。
   - `npx vite build` 构建通过。
2. **后端单元测试（`pytest`）**：
   - `normalize_compose_plan` 接受合法 `custom:<id>` 与 `aiRuleBlock`（含 `rule_spec`），拒绝非法 `preferredView` 或超出 2 块上限的铸造节点；
   - `generate_ai_rule` 在传入 `port_contract` 时正确将契约注入上下文。

### 8.2 浏览器端到端验收场景

1. **场景 1（复用我的积木库）**：
   - 先通过「＋ 创建积木」造一块自定义积木并保存到「我的积木库」→ 打开空白画布点「✨ AI 搭实验」并指定使用该积木 → 预览出现「复用我的积木」徽标 → 应用后连线正常且能拖动滑杆实时联动。
2. **场景 2（跨学科缺块即造）**：
   - 在空白画布打开「✨ AI 搭实验」，输入**不在内置 6 学科内**的需求（如「化学强碱滴定弱酸 pH 曲线实验」或「生态兔狐捕食者-猎物模型」）；
   - 观察两阶段进度条（规划拓扑 → 铸造并校验专属积木）；
   - 预览可见「内置滑杆/视图 + 1 块 AI 现造核心积木」及绿标沙箱通过；
   - 勾选「收入我的积木库」并应用 → 画布自动 `fitAll` 呈现清晰连线拓扑 → 拖动左侧内置滑杆，核心积木与右侧视图同步变化 → 切到「交互仪器态」正常运行 → 打开积木库「我的积木」可看到刚沉淀的新积木。
3. **场景 3（造完即搭）**：
   - 打开「＋ 创建积木」生成一个带输入与输出端口的积木 → 点击「✨ 插入并自动配成实验」→ 画布一次性落位「滑杆 → 新积木 → 视图」并连好线，按 `Ctrl+Z` 可一步完整撤销。
4. **场景 4（原有学科回归不退化）**：
   - 在「✨ AI 搭实验」选择原有「微积分三连实验」「弹簧振子 + 能量守恒」，仍 100% 优先选用内置真内核积木（0 块多余 `aiRuleBlock` 铸造），响应速度不倒退。
