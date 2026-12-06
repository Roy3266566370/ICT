/**
 * SlideWorkshopPluginNode.tsx —— 嵌入通文册 PPT 中的定象坊交互插件节点
 *
 * 直接复用定象坊的 CanvasBoard（交互仪器态），纯前端确定性计算，
 * 支持自由拖动、实时调参、时间轴播放，且离线导出 100% 保留交互。
 */
import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { buildTemplateDoc } from '@/canvas/templateCatalog';
import type { CanvasDoc } from '@/canvas/types';
import type { WorkshopPluginConfig, WorkshopPluginPreset } from '@/document/types';
import {
  applyPresetToDoc, defaultPresetsForTemplate, workshopParamRefs, WORKSHOP_PRESET_PREVIEW_EVENT, WORKSHOP_PRESET_SNAPSHOT_EVENT,
} from '@/canvas/pluginPresets';
import {
  formatParamValue,
  notifyPageExperimentsChanged,
  registerPageExperiment,
  type ActionParamDiff,
  type ControllerApplyResult,
  type PageExperimentAction,
  type RejectedExperimentAction,
} from '@/components/ppt-ai/learning/pageExperimentBridge';
import { richNodeStyle, type SlideRichNodeProps } from './SlideDiagramNode';
import { PresentationSyncContext } from '@/components/presentation/usePresentationSync';
import { useWorkshopPluginPreview } from './useWorkshopPluginPreview';
import './slideRichNodes.css';

const CanvasBoard = lazy(() => import('@/canvas/CanvasBoard').then((m) => ({ default: m.CanvasBoard })));
export const WORKSHOP_EXPERIMENT_PREVIEW_EVENT = 'xiangsheng:workshop-experiment-preview';

// Fixed design canvas: the embedded experiment is always laid out at this
// comfortable widescreen size and then geometrically scaled into the slide
// object.  This mirrors PowerPoint groups: resizing never causes reflow,
// wrapping, clipping or responsive container-query layout changes.
const LOGICAL_STAGE_WIDTH = 1120;
const LOGICAL_STAGE_HEIGHT = 640;

function WorkshopCanvasPreview({ initialDoc, templateKind }: { initialDoc: CanvasDoc; templateKind: string }) {
  const [doc, setDoc] = useState(initialDoc);
  return <Suspense fallback={<div className="slideDemoPreview">正在载入搭建画布…</div>}>
    <CanvasBoard doc={doc} setDoc={setDoc} tool="select" inkColor="#2F3A49" mode="compose" readOnly templateKind={templateKind}
      arrangeTemplate={templateKind === 'custom-work' ? undefined : setDoc}
      renderTools={({ fitAll, zoomBy }) => <div className="slideWorkshopCanvasTools" role="group" aria-label="画布工具坞">
        <button type="button" aria-label="缩小画布" onClick={() => zoomBy(-0.1)}>−</button>
        <button type="button" onClick={fitAll}>适应画布</button>
        <button type="button" aria-label="放大画布" onClick={() => zoomBy(0.1)}>＋</button>
      </div>} />
  </Suspense>;
}

function PluginLiveRunner({
  plugin,
  nodeId,
  authoring,
  expandable,
  readOnly,
  onDocPersist,
  presentationKey,
}: {
  plugin: WorkshopPluginConfig;
  nodeId: string;
  authoring: boolean;
  expandable: boolean;
  readOnly: boolean;
  onDocPersist?: (doc: CanvasDoc) => void;
  presentationKey?: string;
}): JSX.Element {
  const templateKind = plugin.template_kind;
  const initialDoc = useMemo(() => {
    if (plugin.doc) return plugin.doc;
    if (templateKind === 'custom-work') return undefined;
    try { return buildTemplateDoc(templateKind); } catch { return undefined; }
  }, [templateKind, plugin.doc]);
  const [doc, setDoc] = useState(initialDoc);
  const configuredCanvas = plugin.display_mode === 'canvas';
  const [viewOverride, setViewOverride] = useState<'instrument' | 'canvas' | null>(null);
  const [canvasFitRequest, setCanvasFitRequest] = useState(0);
  const showingCanvas = (viewOverride ?? (configuredCanvas ? 'canvas' : 'instrument')) === 'canvas';
  const [dialogMode, setDialogMode] = useState<'canvas' | 'instrument'>();
  const [canvasSnapshot, setCanvasSnapshot] = useState<CanvasDoc>();
  const fullscreen = dialogMode === 'instrument';
  const [requestedPreset, setRequestedPreset] = useState<WorkshopPluginPreset>();
  const defaults = useMemo(() => defaultPresetsForTemplate(templateKind), [templateKind]);
  const [boardHost] = useState(() => {
    const host = document.createElement('div');
    host.className = 'slideWorkshopBoardHost';
    return host;
  });
  const inlineHost = useRef<HTMLDivElement>(null);
  const fullscreenHost = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const fullscreenTrigger = useRef<HTMLButtonElement | null>(null);
  const wasDialogOpen = useRef(false);
  const latest = useRef(doc);
  const sync = useContext(PresentationSyncContext);
  const replace = (next: CanvasDoc | undefined) => { latest.current = next; setDoc(next); };

  useEffect(() => {
    replace(initialDoc);
  }, [initialDoc]);
  useEffect(() => {
    setViewOverride(null);
  }, [plugin.display_mode, templateKind]);
  useEffect(() => {
    if (showingCanvas) setCanvasFitRequest(count => count + 1);
  }, [showingCanvas, fullscreen]);
  useEffect(() => {
    if (!authoring || !initialDoc) return;
    const openPreview = (event: Event) => {
      const { detail } = event as CustomEvent<{ nodeId: string; trigger: HTMLButtonElement }>;
      if (detail.nodeId !== nodeId) return;
      fullscreenTrigger.current = detail.trigger;
      setDialogMode('canvas');
    };
    window.addEventListener(WORKSHOP_EXPERIMENT_PREVIEW_EVENT, openPreview);
    return () => window.removeEventListener(WORKSHOP_EXPERIMENT_PREVIEW_EVENT, openPreview);
  }, [authoring, initialDoc, nodeId]);
  useEffect(() => {
    if (!presentationKey || !sync) return;
    const cached = sync.workshop(presentationKey);
    if (cached) replace(cached);
    const unsubscribe = sync.subscribe(message => {
      if (message.kind === 'workshop' && message.node === presentationKey) replace(message.doc);
      if (message.kind === 'workshop-request' && message.node === presentationKey && latest.current) {
        sync.send({kind: 'workshop', node: presentationKey, doc: latest.current});
      }
    });
    if (!cached) sync.send({kind: 'workshop-request', node: presentationKey});
    return unsubscribe;
  }, [presentationKey, sync]);
  useEffect(() => {
    if (readOnly) return;
    const preview = (event: Event) => {
      const { detail } = event as CustomEvent<{ nodeId: string; preset: WorkshopPluginPreset }>;
      if (detail.nodeId === nodeId) setRequestedPreset({ ...detail.preset });
    };
    const snapshot = (event: Event) => {
      const { detail } = event as CustomEvent<{ nodeId: string; receive: (doc: CanvasDoc) => void }>;
      if (detail.nodeId === nodeId && latest.current) detail.receive(latest.current);
    };
    window.addEventListener(WORKSHOP_PRESET_PREVIEW_EVENT, preview);
    if (authoring) window.addEventListener(WORKSHOP_PRESET_SNAPSHOT_EVENT, snapshot);
    return () => {
      window.removeEventListener(WORKSHOP_PRESET_PREVIEW_EVENT, preview);
      window.removeEventListener(WORKSHOP_PRESET_SNAPSHOT_EVENT, snapshot);
    };
  }, [authoring, nodeId, readOnly]);

  const [aiPulse, setAiPulse] = useState(false);
  const [focusBadge, setFocusBadge] = useState<string | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const tweenFrameRef = useRef<number | null>(null);

  const cancelTween = useCallback(() => {
    if (tweenFrameRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(tweenFrameRef.current);
      tweenFrameRef.current = null;
    }
  }, []);

  const triggerPulse = useCallback((focusTarget?: string) => {
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    setAiPulse(true);
    setFocusBadge(focusTarget ? `聚焦：${focusTarget}` : null);
    pulseTimerRef.current = window.setTimeout(() => {
      setAiPulse(false);
      setFocusBadge(null);
      pulseTimerRef.current = null;
    }, 1500);
  }, []);

  useEffect(() => {
    return () => {
      cancelTween();
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, [cancelTween]);

  const handleSetDocRef = useRef<(next: CanvasDoc) => void>(() => {});
  handleSetDocRef.current = (next: CanvasDoc) => {
    if (readOnly) return;
    replace(next);
    onDocPersist?.(next);
    if (presentationKey) sync?.send({ kind: 'workshop', node: presentationKey, doc: next });
    notifyPageExperimentsChanged();
  };

  const animateWorkshopParams = useCallback(
    (
      baseDoc: CanvasDoc,
      startValues: Record<string, number>,
      targetValues: Record<string, number>,
      allowedKeys?: string[],
    ) => {
      cancelTween();
      const keys = Object.keys(targetValues).filter((k) => {
        const sVal = startValues[k];
        const tVal = targetValues[k];
        return typeof sVal === 'number' && typeof tVal === 'number' && Math.abs(tVal - sVal) > 1e-6;
      });
      if (keys.length === 0 || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        const updated = applyPresetToDoc(baseDoc, { id: 'ai-control', label: 'AI 操控', params: targetValues }, allowedKeys);
        if (updated !== baseDoc) handleSetDocRef.current(updated);
        return;
      }
      const durationMs = 220;
      const startedAt = performance.now();
      const stepFrame = (now: number) => {
        const progress = Math.min(1, (now - startedAt) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const frameParams: Record<string, number> = { ...targetValues };
        for (const key of keys) {
          const sVal = startValues[key];
          const tVal = targetValues[key];
          if (typeof sVal === 'number' && typeof tVal === 'number') {
            frameParams[key] = Number((sVal + (tVal - sVal) * eased).toFixed(5));
          }
        }
        const curDoc = latest.current ?? baseDoc;
        const nextDoc = applyPresetToDoc(curDoc, { id: 'ai-control', label: 'AI 操控', params: frameParams }, allowedKeys);
        if (nextDoc !== curDoc) {
          replace(nextDoc);
          if (progress >= 1) {
            onDocPersist?.(nextDoc);
            if (presentationKey) sync?.send({ kind: 'workshop', node: presentationKey, doc: nextDoc });
            notifyPageExperimentsChanged();
          }
        }
        if (progress < 1) {
          tweenFrameRef.current = window.requestAnimationFrame(stepFrame);
        } else {
          tweenFrameRef.current = null;
        }
      };
      tweenFrameRef.current = window.requestAnimationFrame(stepFrame);
    },
    [cancelTween, onDocPersist, presentationKey, sync],
  );

  useEffect(() => {
    if (readOnly) return;
    const presetList = plugin.presets ?? defaults;
    const allowedKeys = plugin.visible_params && plugin.visible_params.length > 0 ? plugin.visible_params : undefined;
    return registerPageExperiment({
      nodeId,
      getState: () => {
        const current = latest.current;
        if (!current) return null;
        const refs = workshopParamRefs(current).filter((ref) => !allowedKeys || allowedKeys.includes(ref.key));
        return {
          node_id: nodeId,
          kind: 'workshop_plugin',
          title: plugin.title || current.title || '定象坊实验',
          template_kind: templateKind,
          params: refs.map((ref) => ({
            key: ref.key,
            label: ref.displayLabel,
            value: ref.value,
            min: ref.min,
            max: ref.max,
            step: ref.step,
          })),
          presets: presetList.map((p) => ({ id: p.id, label: p.label })),
          focus_targets: refs.map((ref) => ref.key),
        };
      },
      takeSnapshot: () => (latest.current ? structuredClone(latest.current) : undefined),
      restoreSnapshot: (snap) => {
        const saved = snap as CanvasDoc | undefined;
        if (!saved) return;
        cancelTween();
        setRequestedPreset(undefined);
        handleSetDocRef.current(saved);
      },
      pulseHighlight: triggerPulse,
      applyAction: (action: PageExperimentAction): ControllerApplyResult => {
        const current = latest.current;
        const title = plugin.title || current?.title || '定象坊实验';
        if (!current) return null;
        const refs = workshopParamRefs(current).filter((ref) => !allowedKeys || allowedKeys.includes(ref.key));
        const byKey = new Map(refs.map((ref) => [ref.key, ref]));
        const availableParams = refs.map((ref) => (ref.displayLabel !== ref.key ? `${ref.displayLabel} (${ref.key})` : ref.key));

        if (action.type === 'reset') {
          if (!initialDoc) return null;
          cancelTween();
          setRequestedPreset(undefined);
          const initRefs = new Map(workshopParamRefs(initialDoc).map((r) => [r.key, r.value]));
          const diffs: ActionParamDiff[] = refs
            .filter((r) => initRefs.has(r.key) && Math.abs((initRefs.get(r.key) as number) - r.value) > 1e-6)
            .map((r) => ({
              key: r.key,
              label: r.displayLabel,
              before: Number(r.value.toFixed(4)),
              after: Number((initRefs.get(r.key) as number).toFixed(4)),
            }));
          handleSetDocRef.current(structuredClone(initialDoc));
          return {
            node_id: nodeId,
            title,
            type: 'reset',
            description: '已重置为默认参数',
            diffs: diffs.length ? diffs : undefined,
          };
        }

        if (action.type === 'play' || action.type === 'pause' || action.type === 'set_time') {
          return {
            applied: null,
            rejected: [
              {
                node_id: nodeId,
                type: action.type,
                reason: `定象坊插件「${title}」暂不支持对话端直接控制时间轴（${action.type}）`,
              },
            ],
          };
        }

        if (action.type === 'focus') {
          const target = (action.focus_target || '').trim();
          const matched = refs.find(
            (r) =>
              r.key.toLowerCase() === target.toLowerCase() ||
              r.displayLabel.toLowerCase().includes(target.toLowerCase()),
          );
          const label = matched ? matched.displayLabel : target;
          if (!label) {
            return {
              applied: null,
              rejected: [{ node_id: nodeId, type: 'focus', reason: '未指定高亮聚焦目标', available: availableParams }],
            };
          }
          triggerPulse(label);
          return {
            node_id: nodeId,
            title,
            type: 'focus',
            description: `已高亮聚焦「${label}」`,
            focusTarget: label,
          };
        }

        if (action.type === 'apply_preset') {
          const found = action.preset_id ? presetList.find((p) => p.id === action.preset_id) : undefined;
          if (!found) {
            const availPresets = presetList.map((p) => p.label);
            return {
              applied: null,
              rejected: [
                {
                  node_id: nodeId,
                  type: 'apply_preset',
                  reason: availPresets.length
                    ? `未找到预设「${action.preset_id || ''}」，可用的有：${availPresets.join('、')}`
                    : `实验「${title}」暂无可用预设`,
                  available: availPresets,
                },
              ],
            };
          }
          setRequestedPreset({ ...found });
          const updated = applyPresetToDoc(current, found, allowedKeys);
          const nextRefs = new Map(workshopParamRefs(updated).map((r) => [r.key, r.value]));
          const diffs: ActionParamDiff[] = refs
            .filter((r) => nextRefs.has(r.key) && Math.abs((nextRefs.get(r.key) as number) - r.value) > 1e-6)
            .map((r) => ({
              key: r.key,
              label: r.displayLabel,
              before: Number(r.value.toFixed(4)),
              after: Number((nextRefs.get(r.key) as number).toFixed(4)),
            }));
          if (updated !== current) handleSetDocRef.current(updated);
          return {
            node_id: nodeId,
            title,
            type: 'apply_preset',
            description: `已切换至预设「${found.label}」`,
            diffs: diffs.length ? diffs : undefined,
          };
        }

        if (action.type === 'compare' && action.compare_variants && action.compare_variants.length >= 2) {
          const first = action.compare_variants[0];
          if (!first) return null;
          const clampedParams: Record<string, number> = {};
          const startValues: Record<string, number> = {};
          const diffs: ActionParamDiff[] = [];
          for (const [k, raw] of Object.entries(first.params || {})) {
            const ref = byKey.get(k);
            if (!ref || typeof raw !== 'number' || !Number.isFinite(raw)) continue;
            let v = raw;
            if (typeof ref.min === 'number' && Number.isFinite(ref.min)) v = Math.max(ref.min, v);
            if (typeof ref.max === 'number' && Number.isFinite(ref.max)) v = Math.min(ref.max, v);
            startValues[k] = ref.value;
            clampedParams[k] = v;
            diffs.push({
              key: k,
              label: ref.displayLabel,
              before: Number(ref.value.toFixed(4)),
              after: Number(v.toFixed(4)),
            });
          }
          if (Object.keys(clampedParams).length > 0) {
            animateWorkshopParams(current, startValues, clampedParams, allowedKeys);
          }
          return {
            node_id: nodeId,
            title,
            type: 'compare',
            description: `已载入对比组「${first.label}」，可随时切换 ${action.compare_variants.map((v) => v.label).join(' / ')}`,
            diffs: diffs.length ? diffs : undefined,
            compareVariants: action.compare_variants,
            activeVariantIndex: 0,
          };
        }

        if (action.type === 'set_params' || action.type === 'adjust_params') {
          const clampedParams: Record<string, number> = {};
          const startValues: Record<string, number> = {};
          const diffs: ActionParamDiff[] = [];
          const missing: string[] = [];

          const clampRef = (val: number, ref: { min?: number; max?: number }) => {
            let v = val;
            if (typeof ref.min === 'number' && Number.isFinite(ref.min)) v = Math.max(ref.min, v);
            if (typeof ref.max === 'number' && Number.isFinite(ref.max)) v = Math.min(ref.max, v);
            return v;
          };

          if (action.type === 'set_params' && action.params) {
            for (const [k, raw] of Object.entries(action.params)) {
              const ref = byKey.get(k);
              if (!ref) {
                missing.push(k);
                continue;
              }
              if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
              const v = clampRef(raw, ref);
              startValues[k] = ref.value;
              clampedParams[k] = v;
              diffs.push({
                key: k,
                label: ref.displayLabel,
                before: Number(ref.value.toFixed(4)),
                after: Number(v.toFixed(4)),
              });
            }
          } else if (action.type === 'adjust_params') {
            for (const [k, delta] of Object.entries(action.deltas || {})) {
              const ref = byKey.get(k);
              if (!ref) {
                missing.push(k);
                continue;
              }
              if (typeof delta !== 'number' || !Number.isFinite(delta)) continue;
              const v = clampRef(ref.value + delta, ref);
              startValues[k] = ref.value;
              clampedParams[k] = v;
              diffs.push({
                key: k,
                label: ref.displayLabel,
                before: Number(ref.value.toFixed(4)),
                after: Number(v.toFixed(4)),
              });
            }
            for (const [k, scale] of Object.entries(action.scales || {})) {
              const ref = byKey.get(k);
              if (!ref) {
                if (!missing.includes(k)) missing.push(k);
                continue;
              }
              if (typeof scale !== 'number' || !Number.isFinite(scale)) continue;
              const base = clampedParams[k] ?? ref.value;
              const v = clampRef(base * scale, ref);
              startValues[k] = ref.value;
              clampedParams[k] = v;
              const idx = diffs.findIndex((d) => d.key === k);
              const item: ActionParamDiff = {
                key: k,
                label: ref.displayLabel,
                before: Number(ref.value.toFixed(4)),
                after: Number(v.toFixed(4)),
              };
              if (idx >= 0) diffs[idx] = item;
              else diffs.push(item);
            }
          }

          const rejectedList: RejectedExperimentAction[] = missing.length
            ? [
                {
                  node_id: nodeId,
                  type: action.type,
                  reason: `未找到参数 ${missing.join('、')}${availableParams.length ? `，可用的有：${availableParams.join('、')}` : ''}`,
                  available: availableParams,
                },
              ]
            : [];

          if (!diffs.length) {
            return {
              applied: null,
              rejected: rejectedList.length
                ? rejectedList
                : [{ node_id: nodeId, type: action.type, reason: '未匹配到可调节的有效参数', available: availableParams }],
            };
          }

          animateWorkshopParams(current, startValues, clampedParams, allowedKeys);
          return {
            applied: {
              node_id: nodeId,
              title,
              type: 'set_params',
              description: diffs.map((d) => `${d.label} ${formatParamValue(d.before)} → ${formatParamValue(d.after)}`).join('，'),
              diffs,
              focusTarget: diffs.length === 1 ? diffs[0]?.label : undefined,
            },
            rejected: rejectedList.length ? rejectedList : undefined,
          };
        }
        return null;
      },
    });
  }, [animateWorkshopParams, cancelTween, defaults, initialDoc, nodeId, plugin.presets, plugin.title, plugin.visible_params, readOnly, templateKind, triggerPulse]);

  const fitInlineStage = useCallback(() => {
    if (fullscreen) return;
    const host = inlineHost.current;
    if (!host) return;
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (width <= 0 || height <= 0) return;
    boardHost.style.width = `${LOGICAL_STAGE_WIDTH}px`;
    boardHost.style.height = `${LOGICAL_STAGE_HEIGHT}px`;
    boardHost.style.transform = `scale(${width / LOGICAL_STAGE_WIDTH}, ${height / LOGICAL_STAGE_HEIGHT})`;
    boardHost.style.transformOrigin = '0 0';
  }, [boardHost, fullscreen]);

  useLayoutEffect(() => {
    const parent = fullscreen ? fullscreenHost.current : inlineHost.current;
    if (parent) parent.appendChild(boardHost);
    if (fullscreen) {
      boardHost.style.width = '100%';
      boardHost.style.height = '100%';
      boardHost.style.transform = '';
      boardHost.style.transformOrigin = '';
    } else {
      fitInlineStage();
    }
  }, [boardHost, fitInlineStage, fullscreen, doc !== undefined]);
  useLayoutEffect(() => {
    if (dialogMode && dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      // 画布挂载时需要读取已经可见的对话框尺寸，以适应全部积木。
      if (dialogMode === 'canvas') setCanvasSnapshot(latest.current);
    }
    if (!dialogMode && wasDialogOpen.current) fullscreenTrigger.current?.focus();
    wasDialogOpen.current = Boolean(dialogMode);
  }, [dialogMode]);
  useEffect(() => {
    if (fullscreen) return;
    const host = inlineHost.current;
    if (!host) return;
    fitInlineStage();
    const observer = new ResizeObserver(fitInlineStage);
    observer.observe(host);
    return () => observer.disconnect();
  }, [fitInlineStage, fullscreen]);
  useLayoutEffect(() => () => boardHost.remove(), [boardHost]);
  const closeDialog = useCallback(() => {
    setDialogMode(undefined);
    setCanvasSnapshot(undefined);
  }, []);
  useEffect(() => {
    if (!dialogMode) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeDialog();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [closeDialog, dialogMode]);

  const handleArrangeTemplate: React.Dispatch<React.SetStateAction<CanvasDoc>> = (update) => {
    setDoc(prev => {
      if (!prev) return prev;
      const next = typeof update === 'function' ? update(prev) : update;
      latest.current = next;
      return next;
    });
  };
  const handleSetDoc: React.Dispatch<React.SetStateAction<CanvasDoc>> = (update) => {
    if (readOnly || !latest.current) return;
    cancelTween();
    const next = typeof update === 'function' ? update(latest.current) : update;
    if (next === latest.current) return;
    replace(next);
    onDocPersist?.(next);
    if (presentationKey) sync?.send({kind: 'workshop', node: presentationKey, doc: next});
    notifyPageExperimentsChanged();
  };

  if (!doc) return <div className="slideDemoPreview"><strong>此定象坊作品的画布无法读取</strong></div>;
  const toggleViewMode = () => setViewOverride(showingCanvas ? 'instrument' : 'canvas');
  const instrumentDisplayMode = fullscreen
    ? 'full'
    : (plugin.display_mode === 'canvas' ? 'full' : (plugin.display_mode ?? 'compact'));
  return <>
    {expandable && <div className="slideWorkshopPresentationToolbar">
      {!authoring && (
        <button
          type="button"
          aria-label={showingCanvas ? '切到交互仪器' : '切到搭建画布'}
          onClick={toggleViewMode}
        >
          {showingCanvas ? '🎛 切到交互仪器' : '🧩 切到搭建画布'}
        </button>
      )}
      <button type="button" aria-label="全屏展开演示" onClick={event => {
        fullscreenTrigger.current = event.currentTarget;
        setDialogMode('instrument');
      }}>⛶ 全屏展开演示</button>
    </div>}
    {focusBadge && <div className="slideWorkshopAiFocusBadge" role="status">{focusBadge}</div>}
    <div className="slideWorkshopInlineHost" data-ai-pulse={aiPulse || undefined} ref={inlineHost} />
    {dialogMode && createPortal(
      <dialog ref={dialog} aria-label={dialogMode === 'canvas' ? '定象坊搭建画布' : authoring ? '预览定象坊实验' : '全屏定象坊演示'}
        className="slideWorkshopFullScreen" data-workshop-fullscreen data-no-pan
        onClose={closeDialog} onCancel={event => { event.preventDefault(); closeDialog(); }}
        onKeyDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
        <div className="slideWorkshopFullScreenBar">
          <strong>{plugin.title}</strong>
          <div className="slideWorkshopFullScreenActions">
            {fullscreen && !authoring && (
              <button
                type="button"
                aria-label={showingCanvas ? '切到交互仪器' : '切到搭建画布'}
                onClick={toggleViewMode}
              >
                {showingCanvas ? '🎛 切到交互仪器' : '🧩 切到搭建画布'}
              </button>
            )}
            <button type="button" onClick={closeDialog}>{authoring ? '关闭预览' : '退出全屏'}</button>
          </div>
        </div>
        {fullscreen ? <div className="slideRichContent" ref={fullscreenHost} /> : <div className="slideRichContent">
          {canvasSnapshot && <WorkshopCanvasPreview initialDoc={canvasSnapshot} templateKind={templateKind} />}
        </div>}
      </dialog>,
      document.fullscreenElement ?? document.body,
    )}
    {createPortal(<Suspense fallback={<div className="slideDemoPreview"><strong>正在载入定象坊交互插件…</strong></div>}>
      {showingCanvas ? (
        <div className="slideWorkshopCanvasStage" data-workshop-canvas-stage="true">
          <CanvasBoard
            doc={doc}
            setDoc={handleSetDoc}
            tool="select"
            inkColor="#2F3A49"
            mode="compose"
            templateKind={templateKind}
            arrangeTemplate={templateKind === 'custom-work' ? undefined : handleArrangeTemplate}
            readOnly
            interactivePanel={!readOnly}
            interactiveSliders={!readOnly}
            fitRequest={canvasFitRequest}
            renderTools={({ fitAll, zoomBy }) => (
              <div className="slideWorkshopCanvasTools" role="group" aria-label="画布工具坞">
                <button type="button" aria-label="缩小画布" onClick={() => zoomBy(-0.1)}>−</button>
                <button type="button" onClick={fitAll}>适应画布</button>
                <button type="button" aria-label="放大画布" onClick={() => zoomBy(0.1)}>＋</button>
              </div>
            )}
          />
        </div>
      ) : (
        <CanvasBoard
          doc={doc}
          setDoc={handleSetDoc}
          tool="select"
          inkColor="#2F3A49"
          mode="instrument"
          slideInstrument
          templateKind={templateKind}
          workshopEmbed={{
            authoring, requestedPreset, display_mode: instrumentDisplayMode,
            theme: plugin.theme, transparent_bg: plugin.transparent_bg, hide_border: plugin.hide_border,
            visible_params: plugin.visible_params, presets: plugin.presets ?? defaults,
          }}
          onPreviewPreset={authoring ? preset => {
            if (latest.current) replace(applyPresetToDoc(latest.current, preset));
          } : undefined}
          readOnly={readOnly}
          interactivePanel={!readOnly}
          presentationKey={presentationKey}
        />
      )}
    </Suspense>, boardHost)}
  </>;
}

export function SlideWorkshopPluginNode({ node, editing, interactive, clipPath, onPatch, presentationKey }: SlideRichNodeProps & {presentationKey?: string}): JSX.Element {
  const plugin = node.workshop_plugin;
  const title = plugin?.title || node.name || '定象坊插件';
  const category = plugin?.category || '定象坊插件';
  const showInstrument = editing || interactive;
  const previewHost = useRef<HTMLDivElement>(null);
  useWorkshopPluginPreview(previewHost, plugin ?? undefined, editing && !node.locked, preview => {
    if (plugin) onPatch({ workshop_plugin: { ...plugin, preview_data: preview } }, 'workshop-preview');
  });

  return (
    <div
      ref={previewHost}
      className="slideRichNode slideWorkshopNode"
      data-no-pan
      data-scene-workshop-plugin={node.id}
      data-presentation-snapshot={node.id}
      data-transparent-bg={plugin?.transparent_bg || undefined}
      data-hide-border={plugin?.hide_border || undefined}
      data-instrument-theme={plugin?.theme ?? 'auto'}
      style={richNodeStyle(node, showInstrument, clipPath)}
    >
      {editing && interactive && !node.locked && (
        <div className="slideRichGrip" title="拖动调整定象坊插件位置">
          <span>🎛️ {category} · {title}</span>
          <span className="slideWorkshopBadge">原生离线支持</span>
        </div>
      )}
      <div
        className="slideRichContent"
        ref={element => { if (element) element.inert = !interactive; }}
        onPointerDown={(e) => { if (interactive) e.stopPropagation(); }}
        onDoubleClick={(e) => { if (interactive) e.stopPropagation(); }}
        onKeyDown={(e) => { if (interactive && e.key !== 'Escape') e.stopPropagation(); }}
      >
        {plugin ? (
          showInstrument ? (
            <PluginLiveRunner
              key={plugin.template_kind}
              plugin={plugin}
              nodeId={node.id}
              authoring={editing}
              expandable={interactive}
              presentationKey={editing ? undefined : presentationKey}
              readOnly={node.locked || (!editing && node.viewer_editable === false)}
              // 编辑态下的任何参数改动都要写回课件：只在进入内部操作后才接线会让改动留在本地，重开即复原。
              onDocPersist={
                editing && !node.locked
                  ? (nextDoc) => onPatch({ workshop_plugin: { ...plugin, doc: nextDoc } }, 'workshop-doc')
                  : undefined
              }
            />
          ) : plugin.preview_data ? (
            <img className="slideWorkshopPreviewImage" data-workshop-preview alt="" src={plugin.preview_data} draggable={false} />
          ) : (
            <div className="slideDemoPreview">
              <span className="slideWorkshopTag">{category}</span>
              <strong>{title}</strong>
              <p>定象坊交互插件 · 演示态可直接拖动滑杆与时间轴</p>
              <span>▶ 原位交互插件</span>
            </div>
          )
        ) : (
          <div className="slideDemoPreview">
            <strong>未绑定定象坊插件</strong>
            <p>请在右侧属性面板选择一个定象坊交互模板。</p>
          </div>
        )}
      </div>
    </div>
  );
}

export default SlideWorkshopPluginNode;
