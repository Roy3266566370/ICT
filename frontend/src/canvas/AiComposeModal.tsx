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
  summarizeCanvasForCompose,
  type AiComposeMode,
  type AiComposePlan,
} from './aiCompose.ts';
import { forgeComposeRuleNodes, verifyForgedNode, withForgeContract, type ForgeNodeState } from './aiComposeForge.ts';
import { BlockCreatorModal } from './BlockCreatorModal.tsx';
import { defaultAiRulePayload, type AiRuleBlockPayload } from './aiRuleBlock.ts';
import type { CustomBlockRecord } from './customBlocks.ts';
import { createCanvasNode } from './createCanvasNode.ts';
import { NODE_DEFS, nodePorts } from './nodes.tsx';
import type { CanvasDoc } from './types.ts';
import styles from './aiComposeModal.module.css';

interface AiComposeModalProps {
  open: boolean;
  doc: CanvasDoc;
  onClose: () => void;
  customBlocks: readonly CustomBlockRecord[];
  onApply: (nextDoc: CanvasDoc, summary: string, savedRules: AiRuleBlockPayload[]) => void;
}

const COMPOSE_EXAMPLES = [
  { label: '弹簧振子 + 能量守恒', prompt: '搭一个弹簧振子实验，同时连接轨迹仪和能量表观察动能与势能转换' },
  { label: '微积分三连实验', prompt: '创建一个函数源 f(x)=sin(x)+0.3*x^2，分别连接函数图像、导数和定积分视图' },
  { label: '旋转矩阵向量场', prompt: '用时间源驱动旋转矩阵器，再连接到向量场和单位正方形视图观察实时旋转' },
  { label: '化学滴定 pH 曲线', prompt: '搭一个强碱滴定弱酸的 pH 滴定曲线实验。现造一块滴定模型，分别用两个滑杆接入酸浓度和 Ka，输出 pH 序列接通用舞台观察等当点突跃。' },
  { label: '生态捕食者-猎物', prompt: '搭一个生态学 Lotka-Volterra 兔狐种群波动实验。现造一块种群模型，用滑杆接入繁殖率与捕食率，把种群序列输出接通用舞台观察波动。' },
  { label: '抛体运动监控台', prompt: '创建一个抛体实验，连接轨迹仪和能量表观察抛物线运动轨迹与能量变化' },
];

export function AiComposeModal({ open, doc, customBlocks, onClose, onApply }: AiComposeModalProps): JSX.Element | null {
  const canWireExisting = doc.nodes.filter((n) => n.type !== 'portIn' && n.type !== 'portOut').length >= 2;
  const [mode, setMode] = useState<AiComposeMode>('compose');
  const [prompt, setPrompt] = useState('');
  const [stage, setStage] = useState<'plan' | 'forge' | null>(null);
  const loading = stage !== null;
  const request = useRef<AbortController | null>(null);
  const [states, setStates] = useState<Record<string, ForgeNodeState>>({});
  const [save, setSave] = useState(true);
  const [manualRef, setManualRef] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<AiComposePlan | null>(null);

  useEffect(() => {
    if (!open) return;
    setError('');
    setPlan(null);
    setStates({});
    setSave(true);
    setManualRef(null);
    setMode('compose');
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

  const catalog = useMemo(() => buildComposeCatalog(NODE_DEFS, customBlocks), [customBlocks]);
  const forgedPayloads = useMemo(() => new Map(Object.values(states).flatMap((state) =>
    state.status === 'ready' && state.payload ? [[state.ref, state.payload] as const] : [])), [states]);
  const previewResult = useMemo(() => plan
    ? applyComposePlan(doc, plan, NODE_DEFS, nodePorts, createCanvasNode, { customBlocks, forgedPayloads })
    : null, [doc, plan, customBlocks, forgedPayloads]);

  if (!open) return null;

  const forgeNodes = plan?.add_nodes.filter((node) => node.rule_spec) ?? [];
  const incomplete = forgeNodes.some((node) => states[node.ref]?.status !== 'ready');
  const needsVerification = mode === 'compose' && incomplete;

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

  const forge = async (nextPlan: AiComposePlan, signal: AbortSignal, onlyRef?: string) => {
    if (!nextPlan.add_nodes.some((node) => node.rule_spec)) return;
    setStage('forge');
    await forgeComposeRuleNodes(nextPlan, {
      signal, onlyRef, previous: onlyRef ? states : undefined,
      existingNodes: summarizeCanvasForCompose(doc, NODE_DEFS, nodePorts).existing_nodes,
      onProgress: (next) => { if (!signal.aborted) setStates(next); },
    });
  };

  const handleGenerate = async (overridePrompt?: string): Promise<void> => {
    const cleanPrompt = (overridePrompt ?? prompt).trim();
    if (mode === 'compose' && cleanPrompt.length < 2) {
      setError('请先描述你想搭建的实验（或点击下方示例）');
      return;
    }
    if (mode === 'wire_existing' && !canWireExisting) {
      setError('当前画布至少需要 2 个积木才能自动连线，请先切到「一句话搭整套实验」');
      return;
    }
    await runTask('plan', async (signal) => {
      setPlan(null);
      setStates({});
      const { existing_nodes, existing_wires } = summarizeCanvasForCompose(doc, NODE_DEFS, nodePorts);
      const nextPlan = await composeWorkshopCanvas({
        prompt: cleanPrompt || '将当前画布上尚未连接的积木按端口类型合理连接成完整可运行的实验',
        mode,
        catalog,
        existing_nodes,
        existing_wires,
      }, signal);
      signal.throwIfAborted();
      setPlan(nextPlan);
      await forge(nextPlan, signal);
    });
  };

  const handleApply = (): void => {
    if (!plan || !previewResult) return;
    if (previewResult.addedNodeIds.length === 0 && previewResult.addedWireCount === 0) {
      setError('该方案未产生可兼容的新增积木或新连线，请调整描述后重新生成');
      return;
    }
    onApply(previewResult.doc, `${plan.title}（新增 ${previewResult.addedNodeIds.length} 块积木、${previewResult.addedWireCount} 条连线）`,
      save ? [...forgedPayloads.values()] : []);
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
    void handleGenerate(nextPrompt);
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
          const failure = await verifyForgedNode(manualNode, payload,
            plan.wires.filter((wire) => wire.to === ref).map((wire) => wire.toPort));
          if (signal.aborted) return;
          setStates((prev) => ({ ...prev, [ref]: { ...base, status: failure ? 'error' : 'ready', error: failure } }));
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
              {mode === 'compose' ? '想搭什么实验？' : '连线目标补充说明（选填，留空则自动按端口连接）'}
            </span>
            <textarea
              className={styles.textarea}
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={mode === 'compose'
                ? '例如：帮我搭一个弹簧振子实验，同时连接轨迹仪和能量表观察机械能守恒'
                : '例如：把滑杆接到旋转矩阵器，再输出到向量场视图'}
            />
          </label>

          {mode === 'compose' ? (
            <div className={styles.examples}>
              <span className={styles.exampleLabel}>试试直接点：</span>
              {COMPOSE_EXAMPLES.map((ex) => (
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
              : `阶段 2/2：正在铸造并沙箱校验 ${forgeNodes.length} 块专属积木…`}
          </div>}
          {error ? <p className={styles.error} role="alert">{error}</p> : null}

          {plan && previewResult ? (
            <section className={styles.preview} aria-label="编排方案预览">
              <div className={styles.previewHead}>
                <strong>{plan.title}</strong>
                <span className={styles.badge}>
                  +{previewResult.addedNodeIds.length} 积木 · +{previewResult.addedWireCount} 连线
                  {previewResult.skippedWireCount > 0 ? `（已过滤 ${previewResult.skippedWireCount} 条不兼容线）` : ''}
                </span>
              </div>
              <p className={styles.previewSummary}>{plan.summary}</p>
              {plan.add_nodes.length > 0 ? (
                <div className={styles.previewList}>
                  <span className={styles.previewTag}>新增积木：</span>
                  {plan.add_nodes.map((node) => {
                    const state = Object.hasOwn(states, node.ref) ? states[node.ref] : undefined;
                    const custom = node.type.startsWith('custom:');
                    const label = resolvePlanNodeLabel(node.ref);
                    if (!node.rule_spec) return <span key={node.ref} className={styles.nodePill}
                      data-source={custom ? 'custom' : 'builtin'}>{label} · {custom ? '复用我的积木' : '内置真内核'}</span>;
                    return <details key={node.ref} className={styles.forgeCard}>
                      <summary><span className={styles.nodePill} data-source="forge">{label} · 本次 AI 现造</span>
                        {' '}{state?.status === 'ready' ? <strong className={styles.verified}>✓ 沙箱通过</strong>
                          : state?.status === 'error' ? '校验失败' : state?.status === 'verifying' ? '校验中' : '等待或铸造中'}</summary>
                      <p>{state?.payload?.summary || node.rule_spec.summary}</p>
                      {state?.payload?.verificationNote && <p>{state.payload.verificationNote}</p>}
                      {state?.status === 'error' && <>
                        <p role="alert">{state.error}</p>
                        <button type="button" className={styles.secondaryBtn} disabled={loading}
                          onClick={() => void runTask('forge', (signal) => forge(plan, signal, node.ref))}>重试这块</button>
                        <button type="button" className={styles.ghostBtn} disabled={loading}
                          onClick={() => setManualRef(node.ref)}>在创建积木中手动微调</button>
                      </>}
                    </details>;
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
              {previewResult.skippedWires.length > 0 ? (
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
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={() => void handleGenerate()}
            disabled={loading}
          >
            {loading ? 'AI 正在规划积木与连线…' : (plan ? '重新生成方案' : '✨ 生成编排方案')}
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
