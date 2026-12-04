# AI 生成实验全景升级验收记录

## 阶段 0 · 基线

变更前在当前工作区执行方案指定的前端 Node 测试和后端 pytest，两组各通过 41 项。前端类型检查和在线、完整离线、轻量离线构建退出码均为 0。现有离散头数修复已在工作区。其他已有改动予以保留。

本地没有设置 `ICT_CANVAS_TEST_BASE_URL`。真实模型阶段 0 的基线和阶段 2 的改造后样本均待采集。

## 阶段 1 · 固定 Transformer 样板

- `lab408PipelineTypes.ts`、`ruleSandbox.ts`、`aiRuleBlock.ts` 和 `aiRuleVerify.ts` 支持 `panels`、`caption`、`preferredView: "panels"` 和暖冷热图。Worker 在传输前执行 256 KiB 面板与图注遍历预算，主线程复查。规则载荷沿用版本 1。
- `Lab408PipelineNode.tsx`、`lab408Pipeline.module.css`、`InstrumentStage.tsx` 与 `CanvasBoard.tsx` 接入共享渲染、窄屏排列和上游滑杆预设。仪器态自动选用已连线的通用舞台，课件中的紧凑舞台保留自动发现的调参控件。
- 固定样板在 `frontend/e2e/fixtures/attentionPanorama.ts`。用 `scale` 和 `mask` 两个实体滑杆各自连到一个核心。非缩放权重为 `0.7310586`，缩放权重为 `0.6697615`。掩码后未来权重为 0，逐行归一误差小于 `1e-6`。

## 阶段 2 · 本地实现

- `backend/app/workshop/ai_rule.py` 接入编排契约和面板示例，明确同源 A/B、端口标记和数值联动。固定响应回归保留普通正态分布曲线的轻量拓扑。
- `aiCompose.ts` 复用拓扑分列和实际 DOM 避让流程，便签置于源列，核心和舞台按面板需求加宽。 `aiComposeForge.ts` 用上游滑杆步长网格和面板数值校验，保留失败块的单独重试和已通过块复用。现造并发与重试配额沿用基线。
- 本地 `verify/workshop_canvas` 目录由仓库规则忽略。已在该目录的评测脚本和题库中加入三个固定提示、独立会话、重复运行和概要统计。请求数按应用 API 调用计数。运行结果记录输出数值随参数变化的抽查，具体机制仍需按方案逐题核对。

## 阶段 3 前置 · 失败样本修复（2026-12-04）

针对"能落到画布却算不出/画不出对照结果"的三类失败样本：

- **选型按能力匹配。** `ai_rule.py` 新增 `BUILTIN_CAPABILITIES`：`attentionAB` 只声明 `scaled_attention_ab` 且只可连线 `dk`，`optimizerArena` 只声明 `optimizer_compare` 且只可连线 `steps`。选型阶段若把内置块锁定为必需核心，但需求还点名它不支持的机制（头数、因果掩码）或需要外部驱动的控件（学习率、起点、地形），直接拒绝并要求现造 aiRuleBlock。目录项透传 `supports`/`wired_controls`/`capability_note`，提示词要求逐项核对。后续编排类型校验保留，防止乱换核心。
- **优化器必需输入。** 新增 `MANDATORY_WIRED_INPUTS` 与 `_check_mandatory_inputs`：`studyOptim` 的地形/起点 x/y/学习率/步数必须逐口接线，`studyTrajectory` 至少接 SGD 与 Momentum；缺失在应用前报错，不再静默空转。编排提示词要求复用多输入模型时补齐全部标量口。
- **首帧可绘制与舞台选帧。** `aiRuleVerify.ts` 新增 `frameDrawable`/`firstDrawableFrameIndex`，chart 首帧只有标题/摘要/单点即拒绝；仪器态默认游标跳到第一张可绘制帧，所选帧无可画内容时给出明确文字提示而非空白。
- **评测分层记录。** `run_ai_canvas_eval.py` 分别记录 `compose_ok`、`applied`、`first_frame_usable`、`linkage_ok`、`ok`，首帧失败时保存舞台文字与面板数诊断；数值探针同时读取内置热图 aria-label，避免只凭 DOM 变化判断。
- **固定样板补头数。** `attentionPanorama` 增加 `heads` 控制（第 2 头交换 K 特征），沙箱测试断言 head=1→2 改变数值且每行仍归一；e2e 增加头数滑杆操作与数值比对。

| 新增回归 | 覆盖 |
| --- | --- |
| `test_model_selection_rejects_builtin_without_required_mechanisms` | 固定响应把 attentionAB 锁为核心但在含头数/掩码时被拦截，目录带能力字段 |
| `test_model_selection_allows_builtin_without_extra_mechanisms` | 纯缩放需求仍可复用 attentionAB |
| `test_optimizer_requires_all_five_wired_inputs` | 只接学习率的 studyOptim 被拦，五口齐全放行 |
| 前端 `aiRuleVerify` / `ruleSandbox` 新用例 | chart 首帧空/单点拒绝、`firstDrawableFrameIndex` 跳帧、head 数值变化 |

## 复跑命令与结果

| 检查 | 命令与结果 |
| --- | --- |
| 前端回归 | 在 `frontend` 执行方案第 6 节的 `node --test` 命令，51 项通过。 |
| 后端回归 | 在 `backend` 执行 `py -3.11 -m pytest -q tests/test_workshop_ai_rule.py tests/test_workshop_canvas_eval_fixes.py`，46 项通过。 |
| 构建 | 在 `frontend` 执行 `npm run typecheck` 和 `npm run build`，在线、完整离线和轻量离线构建通过。 |
| 固定浏览器样板 | 在 `frontend` 启动 `npm run preview -- --host 127.0.0.1 --port 5188`，设置 `E2E_BASE_URL=http://127.0.0.1:5188`，执行 `npx playwright test -c e2e/playwright.config.ts attention-panorama --output test-results/panorama`。1 项通过。覆盖空白和已有画布编排应用、旧节点坐标保留和实测无叠压、数值联动、保存重开、分享快照以及离线课件。生成桌面、窄屏和离线三张截图。 |
| 兼容浏览器 | 本地执行 `npx playwright test -c e2e/playwright.config.ts deep-workbench lab408-workbench work-share-layout --output test-results/attention-compat`。13 项中 12 项通过，深度学习流形样板的保存后训练用例在查找「开始训练」时超时。对未修改的 Git HEAD 启动独立本地服务并复跑，同一行同样超时。 |

## 真实模型评测

应在同一明确测试环境、同一模型上，分别用改造前后版本执行下列命令。冒烟时使用 `--compose-repeat 1`。改造后评测将 `--panorama-run baseline` 改为 `--panorama-run upgrade`。

```powershell
if (-not $env:ICT_CANVAS_TEST_BASE_URL) { throw '需要明确的测试环境地址' }
py -3.11 verify/workshop_canvas/run_ai_canvas_eval.py --base-url $env:ICT_CANVAS_TEST_BASE_URL --panorama-run baseline --compose-repeat 5 --only CMP-PAN-ATTENTION,CMP-PAN-OPTIMIZER,CMP-PAN-TCP
```

统计和证据产出位于 `verify/workshop_canvas/eval_results.json` 与 `verify/workshop_canvas/evidence`。首轮通过率和最终成功率等真实模型指标暂无样本。阶段 3 等待第 5 节门槛评估，本地构建未部署到正式云端。

## 2026-12-04 · 云端真实模型评测

评测脚本和题库已入库，提交 fafdc62。正式云端前端、后端和离线运行时已发布，公网健康检查通过。基线和新版均使用同一云端服务的 deepseek-v4.1-flash-1017，每阶段每题 5 次，总计 30 次。基线在发布前采集，确认公网加载新版后才启动第二轮。

评测用全新访客画布，执行真实模型编排、浏览器铸造校验、点击应用及滑杆抽查。应用通过要求计划中的节点和连线均落入画布。操作通过还需在仪器态看到可用结果，并检测到滑杆改动使图表的数值或形状发生变化。内置画布的部分热图标记未纳入通用数值抽查，已有显示但未验证联动的案例单列为“已应用”。

| 题目 | 基线操作通过 | 新版已应用 | 新版操作通过 | 新版首轮通过 |
| --- | ---: | ---: | ---: | ---: |
| Transformer | 0/5 | 1/5 | 0/5 | 0/5 |
| 优化器 | 4/5 | 4/5 | 0/5 | 0/5 |
| TCP | 5/5 | 5/5 | 3/5 | 3/5 |
| 合计 | 9/15 | 10/15 | 3/15 | 3/15 |

**未达到下一阶段门槛。** 新版三题均低于 4/5，整体操作通过率由 60% 降至 20%。成功样本从开始到首个可用画面的中位耗时由 21.48 秒增至 29.67 秒，为基线的 1.38 倍，超过 1.2 倍门槛（25.78 秒）。两轮成功样本的最慢耗时分别为 57.70 秒、30.12 秒。基线、升级两轮分别有 22 次、20 次浏览器 AI API 请求，均未记录模型超时。TCP 的画面等待超时是另一个指标。

- Transformer 有 4 次在服务端卡在 attentionAB 类型匹配。另 1 次应用后显示了内置缩放热图，自动探测未确认滑杆联动。即使将这次计为成功，也低于门槛。
- 优化器有 1 次因视图无输入被拒绝。其余 4 次已应用，但学习率探测未发现数值变化。样本截图显示轨迹为空、收敛视图没有曲线数据。
- TCP 5 次均应用。3 次通过联动，其中 2 次显示新 A/B 面板。另 2 次在等待首个可用图表时超时，样本截图显示仪器态主绘图区空白。

逐次原始结果在 verify/workshop_canvas/eval_results.json 的 panorama_runs.baseline 和 panorama_runs.upgrade 字段。截图位于 verify/workshop_canvas/evidence，结果和截图沿用本地忽略规则。

## 2026-12-04 · 阶段 3 前置修复后的复测

发布修复后在同一云端服务（deepseek-v4.1-flash-1017）复跑三题各 5 次。评测脚本新增分层记录，分别统计编排成功、应用成功、首帧可用、数值联动与总通过。

| 题目 | 编排成功 | 应用 | 首帧可用 | 数值联动 | 通过 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Transformer | 0/5 | 0/5 | 0/5 | 0/5 | 0/5 |
| 优化器 | 3/5 | 3/5 | 3/5 | 3/5 | 3/5 |
| TCP | 3/5 | 3/5 | 3/5 | 0/5 | 0/5 |
| 合计 | 6/15 | 6/15 | 6/15 | 3/15 | 3/15 |

成功样本中位耗时 15.78 秒，在 25.78 秒门槛内。整体通过率仍未达 9/15，但失败环节已可区分：

- **Transformer**：5 次都在编排阶段报“目录缺少…必须现造 aiRuleBlock”。选型已按能力正确要求现造（能力校验生效），但编排模型仍塞入非现造节点，属生成未遵守契约，不是选型或渲染缺陷。
- **优化器**：3 次走通 studyOptim 五输入 + 轨迹视图（8 连线，学习率/起点/步数/地形五个滑杆均联动）。失败 2 次是多放一个没接线的「对比舞台」被拓扑校验整单拒绝，已加末次重试自动剔除多余空视图的兜底。
- **TCP**：3 次应用、首帧已渲染双面板（此前的主绘图区空白已消失，说明首帧可绘制判定与舞台选帧修复生效），但 AI 生成规则未真实消费滑杆输入，数值探针读不到变化。另 2 次卡在校验现造端口。

修复优化器空视图后，单独冒烟（`upgrade_smoke`）：TCP 1/1 完全通过（联动生效，31.88 秒），优化器当次撞模型调用超时（66.89 秒），无法判定，需重跑确认。

结论：首帧空白与优化器空视图两类确定性缺陷已修复并回归；Transformer 与 TCP 剩余失败集中在 AI 生成是否遵守契约与是否真实消费滑杆，属阶段 2 提示词与生成质量的持续打磨项，达不到阶段 3 门槛。

## 2026-12-04 · 第三轮复测（现造骨架兜底 + 假参数静态检查）

上一轮修复后云端的第三轮复跑，同一模型与题集，三题各 5 次，总计 15 次。

| 题目 | 编排成功 | 应用 | 首帧可用 | 数值联动 | 通过 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Transformer | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| 优化器 | 4/5 | 2/5 | 2/5 | 2/5 | 2/5 |
| TCP | 5/5 | 4/5 | 4/5 | 4/5 | 4/5 |
| 合计 | 14/15 | 11/15 | 11/15 | 11/15 | 11/15 |

- **Transformer**：5/5 全部通过。现造骨架兜底生效，选型拒绝内置 attentionAB 后由确定性骨架补出缩放/头数/掩码三滑杆的现造核心，铸造与联动都成功。
- **TCP**：4/5 通过，较上轮 0/5 显著改善；假参数静态检查拦下了“接线但不读取”的空消费，剩余 1 次是编排后应用受阻。
- **优化器**：2/5 通过，其余 3 次编排返回 `studyOptim + 通用舞台`（1 根线）。根因是运行期校验失败后走的**骨架兜底内置分支**只把 studyOptim 连到不存在的 `out` 端口、且没补五个必需输入，而骨架返回绕过了拓扑校验，导致画布上出现不能求值的空转实验。

成功样本中位耗时 64.11 秒，超过 25.78 秒门槛。整体 11/15 已达 9/15 的合计门槛，但 Transformer 组达 5/5，优化器组仅 2/5 未达 4/5。

### 第四轮前置修复

针对优化器骨架兜底缺陷做确定性修复（`_forge_skeleton_plan` 内置分支）：

- 新增 `BUILTIN_INPUT_DEFAULTS`：内置多输入核心（studyOptim 五口、optimizerArena/attentionAB 单口）在骨架里补齐对应标量滑杆并逐口接线，滑杆 ref 用序号避免中文键名被 `KEY_RE` 改名导致连线丢失。
- 新增 `BUILTIN_SINK_VIEW`：studyOptim 输出四路（SGD/Momentum/RMSProp/Adam）接 `studyTrajectory` 视图，其余内置核心接通用舞台。
- 骨架返回前统一跑 `normalize_compose_plan` + `_check_compose_topology(repair_orphans=True)`，并允许骨架实际用到的视图类型（如 studyTrajectory）通过类型白名单，避免正确骨架被清洗。

新增回归 `test_builtin_skeleton_wires_all_inputs_and_trajectory_view`：模型两次拒按契约时，骨架产出五口全接、四路输出全接轨迹视图，且直接通过必需输入校验。后端 49 项通过。

部署修复后单独复测优化器 5 次，全部通过（`ok 5/5`，中位约 20.9 秒），骨架兜底不再产出空转实验。随后在同一云端服务跑三题各 5 次的完整复测，结果见下节。

## 2026-12-04 · 第四轮复测（发现评测探针盲点）

修复骨架兜底后在云端跑完整 15 次：编排/应用/首帧均 15/15，但数值联动只有 9/15。逐条看探针记录后发现失败都集中在“曲线中后段才体现参数”的题目：

- **优化器早段失败样本已消失**：3 次返回 `studyOptim + 通用舞台` 的空转实验不再出现，取而代之 5/5 通过。
- **Attention**：2 次失败样本的探针三路全部 `changed=False`，但同一计划类型、同一铸造方式在其它试次里联动成功，说明不是生成缺陷。
- **TCP**：3 次失败样本的应用与首帧都正常（双面板曲线已渲染），探针读数却无变化。

根因在评测脚本自身：探针在停留于首帧（时间轴位置 2/21）时改变参数。TCP 的 ssthresh、优化器的学习率等影响的是后续帧曲线，首帧读数本身不变，因而被误判为“滑杆未联动”。同时有一条 TCP 试次因滑杆在重渲染后元素句柄失效，`Locator.input_value` 超时直接中断整单。

### 评测脚本修正

- **末帧探针**：探针前先把时间轴 `input[aria-label="时间轴位置"]` 推到 `End`，在演化末帧比较参数前后读数，覆盖只在后段体现的参数。
- **滑杆句柄容错**：单个滑杆在重渲染后失效时记录 `slider_unstable` 并继续下一控件，不再中断整次试用。

## 2026-12-04 · 第五轮复测（最终）

末帧探针上线后，在**同一云端服务、同一模型（deepseek-v4.1-flash-1017）、同一题集**上复跑三题各 5 次，总计 15 次。

| 题目 | 编排成功 | 应用 | 首帧可用 | 数值联动 | 通过 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Transformer | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| 优化器 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| TCP | 4/5 | 4/5 | 4/5 | 4/5 | 4/5 |
| 合计 | 14/15 | 14/15 | 14/15 | 14/15 | 14/15 |

- 三个分组都达到 ≥4/5，合计 14/15 超过 ≥9/15 门槛。
- 唯一失败是 TCP #4：编排返回 6 节点方案，前端铸造在“校验现造积木端口”阶段三次重试后仍未通过，对话框停在“校验失败”，未能应用。属单次 AI 生成未满足铸造契约，非渲染或选型缺陷。
- 成功样本从开始到首个可用画面中位耗时 36.46 秒，最慢 119.14 秒，**仍高于 25.78 秒的时延门槛**。通过率已达标，但时延是唯一未达标的阶段 3 指标。

**阶段 3 门槛结论：通过率项达标（14/15、各组 ≥4/5），时延项未达标（36.46 秒 > 25.78 秒）。** 时延主要来自首轮编排 + 现造铸造串行调用（每次模型往返），以及个别试次的重试；继续压缩需要在减少串行模型往返上做工作，不属于本轮确定性缺陷修复范围。

