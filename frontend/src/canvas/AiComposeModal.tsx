/**
 * AiComposeModal.tsx —— 「✨ AI 搭实验 / 连线」编排工作台弹窗
 *
 * 支持双模式：
 *  - 一句话搭整套实验（compose）：复用内置和个人积木，按需铸造并校验新规则；
 *  - 帮当前画布积木连线（wire_existing）：按端口连接现有积木，必要时插入桥接规则。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { composeWorkshopCanvas } from '@/api/workshopAi';
import { errorMessage } from '@/api/client';
import {
  applyComposePlan,
  buildComposeCatalog,
  composeLaneOffsets,
  composeLaneDepths,
  composeTopologyDepths,
  composeWireKey,
  summarizeCanvasForCompose,
  type AiComposeMode,
  type AiComposePlan,
  type ComposePlanNode,
} from './aiCompose.ts';
import { checkConnectedRules, forgeComposeRuleNodes, verifyForgedNode, withForgeContract, type ForgeNodeState } from './aiComposeForge.ts';
import { BlockCreatorModal } from './BlockCreatorModal.tsx';
import { defaultAiRuleParams, defaultAiRulePayload, type AiRuleBlockPayload } from './aiRuleBlock.ts';
import type { CustomBlockRecord } from './customBlocks.ts';
import { createCanvasNode } from './createCanvasNode.ts';
import { NODE_DEFS, nodePorts } from './nodes.tsx';
import { runRuleInSandbox } from './ruleSandbox.ts';
import { PipelineFrameDetails } from './Lab408PipelineNode.tsx';
import type { CanvasDoc, NodeType } from './types.ts';
import styles from './aiComposeModal.module.css';

interface AiComposeModalProps {
  open: boolean;
  doc: CanvasDoc;
  onClose: () => void;
  customBlocks: readonly CustomBlockRecord[];
  loadCustomBlocks: () => Promise<readonly CustomBlockRecord[]>;
  onApply: (nextDoc: CanvasDoc, summary: string, savedRules: AiRuleBlockPayload[]) => void;
}

const COMPOSE_EXAMPLE_GROUPS = [
  {
    label: '数学',
    items: [
      { label: '微积分三连实验', prompt: '创建一个函数源 f(x)=sin(x)+0.3*x^2，分别连接函数图像、导数和定积分视图' },
      { label: '正态分布密度', prompt: '搭一个正态分布密度实验：用滑杆调均值 μ 与标准差 σ，画出密度曲线并标出 ±1σ/±2σ 参考线与 68-95-99.7 区间读数' },
      { label: '旋转矩阵向量场', prompt: '用时间源驱动旋转矩阵器，再连接到向量场和单位正方形视图观察实时旋转' },
    ],
  },
  {
    label: '物理',
    items: [
      { label: '弹簧振子 + 能量守恒', prompt: '搭一个弹簧振子实验，同时连接轨迹仪和能量表观察动能与势能转换' },
      { label: '抛体运动监控台', prompt: '创建一个抛体实验，连接轨迹仪和能量表观察抛物线运动轨迹与能量变化' },
      { label: '单摆周期与能量', prompt: '搭一个单摆实验，用滑杆调摆长和初始摆角，观察周期变化并同时接出能量表' },
    ],
  },
  {
    label: '计算机 408',
    items: [
      { label: 'SCAN 磁盘调度对比', prompt: '搭一个 SCAN 磁盘调度实验：输入磁道请求序列和初始磁头位置，对比 FCFS 与 SCAN 的总寻道长度' },
      { label: 'B 树插入分裂', prompt: '演示 3 阶 B 树依次插入关键字时的节点分裂过程，逐帧显示树结构调整' },
      { label: '进程调度甘特图', prompt: '搭一个进程调度实验：用滑杆调时间片长度，展示轮转调度甘特图与平均周转时间' },
    ],
  },
  {
    label: '化学与经管',
    items: [
      { label: '化学滴定 pH 曲线', prompt: '搭一个强碱滴定弱酸的 pH 滴定曲线实验：用滑杆调酸浓度与 Ka，观察等当点突跃区间' },
      { label: 'SaaS 订阅敏感性', prompt: '搭一个 SaaS 订阅业务财务敏感性模型：用滑杆调客单价、转化率与流失率，实时展示 MRR 与 LTV 曲线和指标读数' },
      { label: '项目 NPV 折现', prompt: '搭一个项目 NPV 现金流折现实验：用滑杆调折现率与年现金流，画出净现值曲线并标注盈亏平衡点' },
    ],
  },
] as const;

const FORGE_STATUS_LABELS: Record<ForgeNodeState['status'], string> = {
  pending: '排队中',
  forging: '铸造中',
  verifying: '敏感性校验中',
  ready: '✓ 通过',
  error: '校验失败',
};

function ForgeLivePreview({ payload }: { payload: AiRuleBlockPayload }): JSX.Element {
  const [run, setRun] = useState<Awaited<ReturnType<typeof runRuleInSandbox>> | null>(null);
  const [error, setError] = useState('');
  const [index, setIndex] = useState(0);
  const [params, setParams] = useState(() => defaultAiRuleParams(payload));
  useEffect(() => {
    setParams(defaultAiRuleParams(payload));
  }, [payload]);
  useEffect(() => {
    let dead = false;
    setError('');
    void runRuleInSandbox(payload.code, { text: payload.defaultText ?? '', params, upstream: [], inputs: {} })
      .then((next) => {
        if (dead) return;
        setRun(next);
        setIndex(0);
      })
      .catch((cause: unknown) => {
        if (dead) return;
        setRun(null);
        setError(cause instanceof Error ? cause.message : '沙箱试跑失败');
      });
    return () => { dead = true; };
  }, [payload, params]);
  const frames = run?.result.frames ?? [];
  const last = Math.max(0, frames.length - 1);
  const frame = frames[Math.min(index, last)];
  return (
    <div className={styles.forgePreview}>
      {error ? <p role="alert">{error}</p> : frame
        ? <PipelineFrameDetails frame={frame} compact showSummary={frames.length <= 1} />
        : <p>沙箱试跑中…</p>}
      {frames.length > 1 ? (
        <div className={styles.previewFrames}>
          <input
            type="range" min={0} max={last} step={1} value={Math.min(index, last)}
            aria-label="铸造预览帧"
            onChange={(event) => setIndex(event.currentTarget.valueAsNumber)}
          />
          <span>{Math.min(index, last) + 1}/{frames.length}</span>
        </div>
      ) : null}
      {payload.presets?.length ? (
        <div className={styles.examples}>
          {payload.presets.slice(0, 4).map((preset) => (
            <button
              key={preset.label}
              type="button"
              className={styles.exampleChip}
              onClick={() => setParams((prev) => ({ ...prev, ...preset.params }))}
            >
              {preset.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function AiComposeModal({ open, doc, customBlocks, loadCustomBlocks, onClose, onApply }: AiComposeModalProps): JSX.Element | null {
  const canWireExisting = doc.nodes.filter((n) => n.type !== 'portIn' && n.type !== 'portOut').length >= 2;
  const [mode, setMode] = useState<AiComposeMode>('compose');
  const [expandProcess, setExpandProcess] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [stage, setStage] = useState<'plan' | 'forge' | null>(null);
  const loading = stage !== null;
  const request = useRef<AbortController | null>(null);
  const [states, setStates] = useState<Record<string, ForgeNodeState>>({});
  const [save, setSave] = useState(true);
  const [manualRef, setManualRef] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<AiComposePlan | null>(null);
  const [exampleGroup, setExampleGroup] = useState<string>(COMPOSE_EXAMPLE_GROUPS[0].label);
  const [disabledRefs, setDisabledRefs] = useState<ReadonlySet<string>>(() => new Set());
  const [disabledWires, setDisabledWires] = useState<ReadonlySet<string>>(() => new Set());
  const [hoverRef, setHoverRef] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError('');
    setPlan(null);
    setStates({});
    setSave(true);
    setManualRef(null);
    setMode('compose');
    setExpandProcess(false);
    setExampleGroup(COMPOSE_EXAMPLE_GROUPS[0].label);
    setDisabledRefs(new Set());
    setDisabledWires(new Set());
    setHoverRef(null);
  }, [open]);
  useEffect(() => () => request.current?.abort(), [open]);

  useEffect(() => {
    if (!open || manualRef) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !loading) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, loading, onClose, manualRef]);

  const expandedPrompt = mode === 'compose' && expandProcess ? prompt : undefined;
  const catalog = useMemo(() => buildComposeCatalog(NODE_DEFS, customBlocks, expandedPrompt), [customBlocks, expandedPrompt]);
  const forgedPayloads = useMemo(() => new Map(Object.values(states).flatMap((state) =>
    state.status === 'ready' && state.payload ? [[state.ref, state.payload] as const] : [])), [states]);
  const effectivePlan = useMemo(() => plan ? {
    ...plan,
    add_nodes: plan.add_nodes.filter((node) => !disabledRefs.has(node.ref)),
    wires: plan.wires.filter((wire) => !disabledRefs.has(wire.from) && !disabledRefs.has(wire.to)
      && !disabledWires.has(composeWireKey(wire))),
  } : null, [plan, disabledRefs, disabledWires]);
  const previewResult = useMemo(() => effectivePlan
    ? applyComposePlan(doc, effectivePlan, NODE_DEFS, nodePorts, createCanvasNode, { customBlocks, forgedPayloads })
    : null, [doc, effectivePlan, customBlocks, forgedPayloads]);

  const topology = useMemo(() => {
    if (!plan) return null;
    const addedTypes = new Map(plan.add_nodes.map((node) => [node.ref, node.type]));
    const involved = new Set<string>();
    for (const wire of plan.wires) {
      involved.add(wire.from);
      involved.add(wire.to);
    }
    for (const node of plan.add_nodes) involved.add(node.ref);
    const labelOf = (id: string): string => {
      const added = plan.add_nodes.find((node) => node.ref === id);
      if (added) {
        return added.label || added.rule_spec?.title
          || catalog.find((item) => item.type === added.type)?.title || added.type;
      }
      const existing = doc.nodes.find((node) => node.id === id);
      const text = existing?.text && !existing.text.includes('\n') ? existing.text.trim().slice(0, 14) : '';
      return text || (existing ? NODE_DEFS[existing.type]?.title ?? existing.type : id);
    };
    const roleOf = (type: string): 'source' | 'compute' | 'view' => {
      const badge = catalog.find((item) => item.type === type)?.badge
        ?? NODE_DEFS[type as NodeType]?.badge ?? '';
      if (badge === '源') return 'source';
      if (badge === '视图' || type === 'universalStageView') return 'view';
      return 'compute';
    };
    const listed = [
      ...plan.add_nodes.map((node) => ({ id: node.ref, added: true })),
      ...doc.nodes.filter((node) => involved.has(node.id) && !addedTypes.has(node.id))
        .map((node) => ({ id: node.id, added: false })),
    ];
    const nodes = listed.map((entry) => ({
      ...entry, label: labelOf(entry.id), role: roleOf(addedTypes.get(entry.id) ?? doc.nodes.find((n) => n.id === entry.id)?.type ?? ''),
      x: 0, y: 0,
    }));
    // 按有向边 longest-path 深度分列，避免同列连线回绕穿卡
    const depths = plan.add_nodes.some(({ lane }) => lane !== undefined)
      ? composeLaneDepths([...plan.add_nodes, ...listed.filter(({ added }) => !added)
        .map(({ id }) => ({ ref: id, type: '' }))], plan.wires)
      : composeTopologyDepths(nodes.map((node) => node.id), plan.wires);
    const columns = new Map<number, typeof nodes>();
    for (const node of nodes) {
      const depth = Math.min(depths.get(node.id) ?? 0, nodes.length);
      const list = columns.get(depth) ?? [];
      list.push(node);
      columns.set(depth, list);
    }
    const colGap = 44;
    const rowGap = 52;
    const lanes = new Map(plan.add_nodes.flatMap(({ ref, lane }) => lane === undefined ? [] : [[ref, lane] as const]));
    const laneOffsets = lanes.size ? composeLaneOffsets([...columns.values()], ({ id }) => lanes.get(id), () => 36, 16) : undefined;
    let maxDepth = 0;
    for (const depth of columns.keys()) maxDepth = Math.max(maxDepth, depth);
    let maxRows = 1;
    for (const [depth, list] of columns) {
      list.forEach((node, index) => {
        node.x = 12 + depth * (140 + colGap);
        node.y = 14 + (laneOffsets?.get(node) ?? index * rowGap);
        maxRows = Math.max(maxRows, Math.floor((node.y - 14) / rowGap) + 1);
      });
      maxRows = Math.max(maxRows, list.length);
    }
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const edges = plan.wires.flatMap((wire) => {
      const from = byId.get(wire.from);
      const to = byId.get(wire.to);
      if (!from || !to) return [];
      return [{
        key: composeWireKey(wire), from: wire.from, to: wire.to,
        x1: from.x + 140, y1: from.y + 18, x2: to.x, y2: to.y + 18,
        sameColumn: to.x <= from.x,
        bottom: from.y + 36, top: to.y,
      }];
    });
    return {
      nodes, edges,
      width: 12 + maxDepth * (140 + colGap) + 140 + 12,
      height: Math.max(110, 28 + maxRows * rowGap),
    };
  }, [plan, doc, catalog]);

  const related = useMemo(() => {
    if (!hoverRef || !plan) return null;
    const ids = new Set<string>([hoverRef]);
    for (const wire of plan.wires) {
      if (wire.from === hoverRef) ids.add(wire.to);
      if (wire.to === hoverRef) ids.add(wire.from);
    }
    return ids;
  }, [hoverRef, plan]);

  if (!open) return null;

  const forgeNodes = plan?.add_nodes.filter((node) => node.rule_spec) ?? [];
  const activeForgeNodes = forgeNodes.filter((node) => !disabledRefs.has(node.ref));
  const incomplete = activeForgeNodes.some((node) => states[node.ref]?.status !== 'ready');
  const needsVerification = mode === 'compose' && incomplete;
  // 铸造未完成时端口尚未就绪，过滤线数无意义，先展示中性校验提示，待铸造完成再结算
  const settlingWires = stage === 'forge' || needsVerification;
  const toggleRef = (ref: string): void => {
    setDisabledRefs((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  };
  const toggleWire = (key: string): void => {
    setDisabledWires((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const runTask = async (phase: 'plan' | 'forge', run: (signal: AbortSignal) => Promise<void>) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setStage(phase);
    try {
      await run(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setStage(null);
      }
    }
  };

  const forge = async (
    nextPlan: AiComposePlan, signal: AbortSignal, onlyRef?: string, previousPlan?: AiComposePlan | null,
  ) => {
    if (!nextPlan.add_nodes.some((node) => node.rule_spec)) return;
    setStage('forge');
    await forgeComposeRuleNodes(nextPlan, {
      signal, onlyRef, previous: onlyRef || previousPlan ? states : undefined,
      previousPlan: previousPlan ?? undefined,
      existingSliders: doc.nodes.filter(({ type }) => type === 'slider')
        .map(({ id, type, params }) => ({ ref: id, type, params })),
      existingNodes: summarizeCanvasForCompose(doc, NODE_DEFS, nodePorts).existing_nodes,
      onProgress: (next) => { if (!signal.aborted) setStates(next); },
    });
  };

  const handleGenerate = async (options?: { previousPlan?: boolean; promptOverride?: string }): Promise<void> => {
    const cleanPrompt = (options?.promptOverride ?? prompt).trim();
    if (mode === 'compose' && cleanPrompt.length < 2) {
      setError('请先描述你想搭建的实验（或点击下方示例）');
      return;
    }
    if (mode === 'wire_existing' && !canWireExisting) {
      setError('当前画布至少需要 2 个积木才能自动连线，请先切到「一句话搭整套实验」');
      return;
    }
    const basePlan = options?.previousPlan && plan ? plan : null;
    await runTask('plan', async (signal) => {
      if (!basePlan) {
        setPlan(null);
        setStates({});
      }
      setDisabledRefs(new Set());
      setDisabledWires(new Set());
      setHoverRef(null);
      const { existing_nodes, existing_wires } = summarizeCanvasForCompose(doc, NODE_DEFS, nodePorts);
      const requestCatalog = mode === 'compose' && expandProcess
        ? buildComposeCatalog(NODE_DEFS, await loadCustomBlocks(), cleanPrompt) : catalog;
      signal.throwIfAborted();
      const nextPlan = await composeWorkshopCanvas({
        prompt: cleanPrompt || '将当前画布上尚未连接的积木按端口类型合理连接成完整可运行的实验',
        mode,
        catalog: requestCatalog,
        existing_nodes,
        existing_wires,
        ...(mode === 'compose' && expandProcess ? { expand_process: true } : {}),
        ...(basePlan ? { previous_plan: basePlan } : {}),
      }, signal);
      signal.throwIfAborted();
      setPlan(nextPlan);
      await forge(nextPlan, signal, undefined, basePlan);
    });
  };

  const handleApply = (): void => {
    if (!plan || !previewResult) return;
    if (previewResult.addedNodeIds.length === 0 && previewResult.addedWireCount === 0) {
      setError('该方案未产生可兼容的新增积木或新连线，请调整描述后重新生成');
      return;
    }
    const savedRules = save
      ? [...forgedPayloads.entries()].filter(([ref]) => !disabledRefs.has(ref)).map(([, payload]) => payload)
      : [];
    onApply(previewResult.doc, `${plan.title}（新增 ${previewResult.addedNodeIds.length} 块积木、${previewResult.addedWireCount} 条连线）`,
      savedRules);
    onClose();
  };

  const resolvePlanNodeLabel = (refOrId: string): string => {
    const added = plan?.add_nodes.find((n) => n.ref === refOrId);
    if (added) {
      return added.label || added.rule_spec?.title || catalog.find((item) => item.type === added.type)?.title || added.type;
    }
    const existing = doc.nodes.find((n) => n.id === refOrId);
    if (existing) {
      return (existing.text && !existing.text.includes('\n') ? existing.text.trim().slice(0, 20) : '')
        || NODE_DEFS[existing.type]?.title
        || existing.type;
    }
    return refOrId;
  };

  const handleFixWires = (): void => {
    if (!plan || !previewResult?.skippedWires.length) return;
    const reasons = previewResult.skippedWires.slice(0, 8)
      .map((wire) => `${resolvePlanNodeLabel(wire.from)}.${wire.fromPort} → ${resolvePlanNodeLabel(wire.to)}.${wire.toPort}：${wire.reason}`)
      .join('；');
    const nextPrompt = `${prompt.trim() || plan.title}。上次方案中有 ${previewResult.skippedWires.length} 条连线未接通：${reasons}。请修正端口或新增桥接积木，确保每条线都真实接通。`;
    setPrompt(nextPrompt);
    void handleGenerate({ previousPlan: true, promptOverride: nextPrompt });
  };

  const manualNode = forgeNodes.find((node) => node.ref === manualRef);
  if (manualNode?.rule_spec && plan) {
    const spec = manualNode.rule_spec;
    const state = states[manualNode.ref];
    const initial = state?.payload ?? { ...defaultAiRulePayload(), title: spec.title,
      prompt: spec.prompt, summary: spec.summary ?? '', preferredView: spec.preferredView };
    return <BlockCreatorModal open initialPayload={withForgeContract(initial, spec)} initialError={state?.error}
      onClose={() => setManualRef(null)}
      onInsert={async (draft, params, text, shouldSave) => {
        const payload = withForgeContract({
          ...draft, defaultText: text,
          controls: draft.controls.map((control) => ({ ...control, value: params[control.key] ?? control.value })),
        }, spec);
        setManualRef(null);
        if (shouldSave) setSave(true);
        await runTask('forge', async (signal) => {
          const ref = manualNode.ref;
          const base = { ref, title: spec.title, attempts: state?.attempts ?? 0, payload };
          setStates((prev) => ({ ...prev, [ref]: { ...base, status: 'verifying' } }));
          const sourcePlan = { ...plan, add_nodes: [...plan.add_nodes,
            ...doc.nodes.filter(({ type }) => type === 'slider').map(({ id, type, params }) => ({ ref: id, type, params })),
          ] };
          const failure = await verifyForgedNode(manualNode, payload,
            plan.wires.filter((wire) => wire.to === ref).map((wire) => wire.toPort),
            { sourcePlan });
          if (signal.aborted) return;
          const next: Record<string, ForgeNodeState> = { ...states,
            [ref]: { ...base, status: failure ? 'error' : 'ready', error: failure },
          };
          if (!failure) {
            const faults = await checkConnectedRules(sourcePlan, next, undefined, signal);
            for (const [key, error] of faults) next[key] = { ...next[key]!, status: 'error', error };
          }
          if (!signal.aborted) setStates(next);
        });
      }} />;
  }

  return (
    <div className={styles.backdrop} role="dialog" aria-modal="true" aria-labelledby="ai-compose-title">
      <div className={styles.modal}>
        <header className={styles.head}>
          <div>
            <h2 id="ai-compose-title" className={styles.title}>✨ AI 自动搭实验 &amp; 智能连线</h2>
            <p className={styles.sub}>AI 优先复用内置与个人积木，缺少时现造并校验。应用后支持 Ctrl+Z 一键撤销。</p>
          </div>
          <button type="button" className={styles.closeBtn} aria-label="关闭" onClick={onClose} disabled={loading}>×</button>
        </header>

        <div className={styles.modeRow} role="tablist" aria-label="编排模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'compose'}
            className={styles.modeBtn}
            disabled={loading}
            onClick={() => { setMode('compose'); setError(''); setPlan(null); }}
          >
            ✨ 一句话搭整套实验
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'wire_existing'}
            className={styles.modeBtn}
            disabled={loading}
            onClick={() => { setMode('wire_existing'); setError(''); setPlan(null); }}
          >
            🔗 帮当前画布积木连线（现有 {doc.nodes.length} 块）
          </button>
        </div>

        <div className={styles.body}>
          <label className={styles.field}>
            <span className={styles.label}>
              {mode === 'compose'
                ? (plan ? '基于当前方案继续修改' : '想搭什么实验？')
                : '连线目标补充说明（选填，留空则自动按端口连接）'}
            </span>
            <textarea
              className={styles.textarea}
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={mode === 'compose'
                ? (plan ? '例如：再接一个能量表 / 把弹簧换成单摆 / 增加一个指标读数'
                  : '例如：帮我搭一个弹簧振子实验，同时连接轨迹仪和能量表观察机械能守恒')
                : '例如：把滑杆接到旋转矩阵器，再输出到向量场视图'}
            />
          </label>

          {mode === 'compose' && <label className={styles.saveOption}>
            <input type="checkbox" checked={expandProcess} disabled={loading}
              onChange={(event) => {
                setExpandProcess(event.target.checked);
                setPlan(null);
                setStates({});
                setError('');
              }} />
            展开过程
          </label>}

          {mode === 'compose' ? (
            <div className={styles.examples}>
              <div className={styles.groupRow} role="tablist" aria-label="示例学科分组">
                {COMPOSE_EXAMPLE_GROUPS.map((group) => (
                  <button
                    key={group.label}
                    type="button"
                    role="tab"
                    aria-selected={exampleGroup === group.label}
                    className={styles.groupChip}
                    onClick={() => setExampleGroup(group.label)}
                  >
                    {group.label}
                  </button>
                ))}
              </div>
              <span className={styles.exampleLabel}>试试直接点：</span>
              {(COMPOSE_EXAMPLE_GROUPS.find((group) => group.label === exampleGroup) ?? COMPOSE_EXAMPLE_GROUPS[0]).items.map((ex) => (
                <button
                  key={ex.label}
                  type="button"
                  className={styles.exampleChip}
                  onClick={() => { setPrompt(ex.prompt); setError(''); }}
                >
                  {ex.label}
                </button>
              ))}
            </div>
          ) : null}

          {stage && <div className={styles.progress} role="status">
            <progress max={2} value={stage === 'plan' ? 1 : 2} />
            {stage === 'plan' ? '阶段 1/2：正在分析需求并规划积木拓扑…'
              : `阶段 2/2：正在铸造并沙箱校验 ${activeForgeNodes.length} 块专属积木…`}
          </div>}
          {error ? <p className={styles.error} role="alert">{error}</p> : null}

          {plan && previewResult ? (
            <section className={styles.preview} aria-label="编排方案预览">
              <div className={styles.previewHead}>
                <strong>{plan.title}</strong>
                <span className={styles.badge}>
                  +{previewResult.addedNodeIds.length} 积木 · +{previewResult.addedWireCount} 连线
                  {settlingWires ? '（正在校验现造积木端口…）'
                    : previewResult.skippedWireCount > 0 ? `（已过滤 ${previewResult.skippedWireCount} 条不兼容线）` : ''}
                </span>
              </div>
              <p className={styles.previewSummary}>{plan.summary}</p>
              {topology ? (
                <div>
                  <svg
                    className={styles.topology}
                    viewBox={`0 0 ${topology.width} ${topology.height}`}
                    role="img"
                    aria-label="方案拓扑缩略图"
                  >
                    <defs>
                      <marker id="composeArrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
                        <path d="M0,0 L6,3 L0,6 z" fill="#8a745c" />
                      </marker>
                    </defs>
                    {topology.edges.map((edge) => {
                      const killed = disabledRefs.has(edge.from) || disabledRefs.has(edge.to)
                        || disabledWires.has(edge.key);
                      const dim = related ? !(edge.from === hoverRef || edge.to === hoverRef) : false;
                      const d = edge.sameColumn
                        ? `M ${edge.x2 - 26} ${edge.bottom} C ${edge.x2 - 54} ${edge.bottom + 26}, ${edge.x2 - 54} ${edge.top - 26}, ${edge.x2 - 26} ${edge.top}`
                        : `M ${edge.x1} ${edge.y1} C ${edge.x1 + 44} ${edge.y1}, ${edge.x2 - 44} ${edge.y2}, ${edge.x2} ${edge.y2}`;
                      return (
                        <path
                          key={edge.key}
                          className={styles.topoEdge}
                          data-disabled={killed || undefined}
                          d={d}
                          fill="none"
                          stroke={killed ? '#c9c2b6' : dim ? '#cbb9a6' : '#8a745c'}
                          strokeWidth={killed ? 1 : 1.6}
                          strokeDasharray={killed ? '3 3' : undefined}
                          markerEnd="url(#composeArrow)"
                          onClick={() => toggleWire(edge.key)}
                        >
                          <title>点击{disabledWires.has(edge.key) ? '恢复' : '取消'}此连线</title>
                        </path>
                      );
                    })}
                    {topology.nodes.map((node) => {
                      const killed = disabledRefs.has(node.id);
                      const dim = related ? !related.has(node.id) : false;
                      const fill = node.role === 'source' ? '#dce8f5' : node.role === 'view' ? '#e6f2e9' : '#f7e8dd';
                      return (
                        <g
                          key={node.id}
                          className={styles.topoNode}
                          opacity={killed ? 0.35 : dim ? 0.4 : 1}
                          onMouseEnter={() => setHoverRef(node.id)}
                          onMouseLeave={() => setHoverRef(null)}
                          onClick={() => { if (node.added) toggleRef(node.id); }}
                        >
                          <rect x={node.x} y={node.y} width={140} height={36} rx={8} fill={fill}
                            stroke={killed ? '#b9b1a3' : '#b65a3c'} strokeWidth={1} />
                          <text x={node.x + 10} y={node.y + 22} fontSize={10.5} fill="#334155">
                            {node.label.slice(0, killed ? 7 : 9)}{killed ? '（已取消）' : ''}
                          </text>
                          {node.added ? <circle cx={node.x + 132} cy={node.y + 8} r={3.5}
                            fill={killed ? '#b9b1a3' : '#2E8B57'} /> : null}
                        </g>
                      );
                    })}
                  </svg>
                  <p className={styles.previewSummary}>点击方块或连线可取消/恢复该项；悬停查看上下游。</p>
                </div>
              ) : null}
              {plan.add_nodes.length > 0 ? (
                <div className={styles.previewList}>
                  <span className={styles.previewTag}>新增积木：</span>
                  {plan.add_nodes.map((node, index) => {
                    const state = Object.hasOwn(states, node.ref) ? states[node.ref] : undefined;
                    const custom = node.type.startsWith('custom:');
                    const label = resolvePlanNodeLabel(node.ref);
                    const disabled = disabledRefs.has(node.ref);
                    if (!node.rule_spec) return (
                      <button
                        key={node.ref}
                        type="button"
                        className={styles.nodePill}
                        data-source={custom ? 'custom' : 'builtin'}
                        aria-pressed={!disabled}
                        onClick={() => toggleRef(node.ref)}
                      >
                        {disabled ? '✕ ' : ''}{label} · {custom ? '复用我的积木' : '内置真内核'}
                      </button>
                    );
                    const status = state?.status;
                    return (
                      <details key={node.ref} className={styles.forgeCard} open={index === 0 && !disabled}>
                        <summary>
                          <span className={styles.nodePill} data-source="forge">{disabled ? '✕ ' : ''}{label} · 本次 AI 现造</span>
                          {' '}
                          <span className={styles.stageDot} data-status={status ?? 'pending'} />
                          <span className={styles.verified}>{FORGE_STATUS_LABELS[status ?? 'pending']}</span>
                        </summary>
                        <p>{state?.payload?.summary || node.rule_spec.summary}</p>
                        {state?.payload?.verificationNote && <p>{state.payload.verificationNote}</p>}
                        {status === 'ready' && state?.payload ? <ForgeLivePreview payload={state.payload} /> : null}
                        {status === 'error' && <>
                          <p role="alert">{state?.error}</p>
                          <button type="button" className={styles.secondaryBtn} disabled={loading}
                            onClick={() => void runTask('forge', (signal) => forge(plan, signal, node.ref))}>重试这块</button>
                          <button type="button" className={styles.ghostBtn} disabled={loading}
                            onClick={() => setManualRef(node.ref)}>微调这块</button>
                        </>}
                        <button type="button" className={styles.ghostBtn} onClick={() => toggleRef(node.ref)}>
                          {disabled ? '恢复这块' : '取消这块并继续'}
                        </button>
                      </details>
                    );
                  })}
                </div>
              ) : null}
              {plan.wires.length > 0 ? (
                <ul className={styles.wireList}>
                  {plan.wires.map((w, idx) => (
                    <li key={`${w.from}-${w.to}-${idx}`}>
                      {resolvePlanNodeLabel(w.from)} <code>.{w.fromPort}</code> → {resolvePlanNodeLabel(w.to)} <code>.{w.toPort}</code>
                    </li>
                  ))}
                </ul>
              ) : null}
              {!settlingWires && previewResult.skippedWires.length > 0 ? (
                <details className={styles.skipped}>
                  <summary>已过滤 {previewResult.skippedWires.length} 条不兼容连线（点击展开原因）</summary>
                  <ul className={styles.wireList}>
                    {previewResult.skippedWires.map((wire, idx) => (
                      <li key={`${wire.from}-${wire.to}-${idx}`} data-error="true">
                        {resolvePlanNodeLabel(wire.from)} <code>.{wire.fromPort}</code> → {resolvePlanNodeLabel(wire.to)} <code>.{wire.toPort}</code>：{wire.reason}
                      </li>
                    ))}
                  </ul>
                  <button type="button" className={styles.secondaryBtn} disabled={loading} onClick={handleFixWires}>
                    ✨ 让 AI 自动补桥接积木 / 修正连线
                  </button>
                </details>
              ) : null}
            </section>
          ) : null}
        </div>

        <footer className={styles.foot}>
          {forgeNodes.length > 0 && <label className={styles.saveOption}>
            <input type="checkbox" checked={save} onChange={(event) => setSave(event.target.checked)} />
            同时将本次现造积木收入「我的积木库」
          </label>}
          <button type="button" className={styles.ghostBtn} onClick={() => { request.current?.abort(); onClose(); }}>
            取消
          </button>
          {plan ? (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => void handleGenerate({ previousPlan: false })}
              disabled={loading}
            >
              重新从头规划
            </button>
          ) : null}
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={() => void handleGenerate(plan ? { previousPlan: true } : undefined)}
            disabled={loading}
          >
            {loading ? 'AI 正在规划积木与连线…' : (plan ? '✨ 基于当前方案继续修改' : '✨ 生成编排方案')}
          </button>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={handleApply}
            disabled={loading || !plan || needsVerification}
          >
            {needsVerification ? '现造积木通过校验后可应用' : incomplete ? '忽略未通过的积木并应用其余部分' : '一键应用到画布'}
          </button>
        </footer>
      </div>
    </div>
  );
}
