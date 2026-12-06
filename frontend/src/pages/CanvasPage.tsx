/**
 * CanvasPage.tsx —— 定象坊·画布（/canvas）
 *
 * 万象的主功能形态：一张自由画布，活对象可摆可连线，空白处可手写。
 * 持久化双轨：localStorage 兜底（离线不丢）+ 定象坊后端（?work=wk_id 已存作品）。
 * 撤销/重做按编辑突发合并（400ms 内连续改动算一步）；发布后走 work-shares 快照。
 * 对象端口协议、多级求值（engine）、命名端口连线、动画源见 `canvas/` 目录。
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { CanvasBoard, type RuleFuseRequest, type RuleWireRequest } from '@/canvas/CanvasBoard.tsx';
import { PALETTE_GROUPS, NODE_DEFS, nodePorts } from '@/canvas/nodes.tsx';
import { buildTemplateDoc } from '@/canvas/templateCatalog.ts';
import { isCalculusSandboxKind } from '@/canvas/calculusSandboxes.ts';
import { isDeepPanoramaTemplateKind } from '@/canvas/deepPanoramaTemplates.ts';
import { defaultAiRuleParams, serializeAiRulePayload, type AiRuleBlockPayload } from '@/canvas/aiRuleBlock.ts';
import {
  cloudBlueprintToRecord,
  customBlockBadge,
  exportBlueprintPackage,
  importCustomBlocksLocal,
  instantiateCustomBlock,
  listCustomBlocks,
  mergeBlueprintLibraries,
  parseBlueprintPackage,
  recordToCloudBlueprintInput,
  removeCustomBlock,
  saveCustomAiRuleBlock,
  type CustomBlockRecord,
} from '@/canvas/customBlocks.ts';
const MathLiveFloatingKeypad = lazy(() => import('@/canvas/MathLiveFloatingKeypad'));
import { BlockCreatorModal } from '@/canvas/BlockCreatorModal.tsx';
import { applyComposePlan, buildStarterExperimentForRule } from '@/canvas/aiCompose.ts';
import { AiComposeModal } from '@/canvas/AiComposeModal.tsx';
import { nextId, clamp } from '@/canvas/math.ts';
import type { CanvasDoc, CanvasTool, InkStroke, NodeType } from '@/canvas/types.ts';
import { blueprintsApi, worksApi } from '@/api/works';
import { useScopedQueryKeys } from '@/api/queryKeys';
import { extractInkFormula, type InkNodeType } from '@/api/labs';
import { useQueryClient } from '@tanstack/react-query';
import { PublishDialog } from '@/components/plaza/PublishDialog';
import type { ListingOptions } from '@/api/plazaTypes';
import { errorMessage } from '@/api/client';
import { createCanvasNode } from '@/canvas/createCanvasNode.ts';
import { sanitizeCanvasDoc } from '@/canvas/sanitizeDoc.ts';
import { compileExpression } from '@/labs/expr';
import { fitFreehandCurve, curveFamilyLabel, type CurveFitResult } from '@/labs/curveFit';
import { useAccountScope, useAccountSessionStore, useAccountStatus } from '@/state/accountSession';
import { resolveCanvasReturnOrigin } from '@/utils/returnOrigin';
import styles from './CanvasPage.module.css';

interface InkReviewState {
  strokes: InkStroke[];
  latex: string;
  nodeType: InkNodeType;
  expression: string;
  matrix?: { a: number; b: number; c: number; d: number };
  note?: string;
}

interface FitReviewEntry {
  stroke: InkStroke;
  fit?: CurveFitResult;
  reason?: string;
}

interface FitReviewState {
  entries: FitReviewEntry[];
}

function InkThumbnail({ strokes }: { strokes: InkStroke[] }): JSX.Element | null {
  const points = strokes.flatMap((stroke) => stroke.points);
  if (!points.length) return null;
  const minX = Math.min(...points.map((point) => point[0]));
  const maxX = Math.max(...points.map((point) => point[0]));
  const minY = Math.min(...points.map((point) => point[1]));
  const maxY = Math.max(...points.map((point) => point[1]));
  const pad = Math.max(10, Math.max(maxX - minX, maxY - minY) * 0.08);
  return <svg
    className={styles.inkThumb}
    viewBox={`${minX - pad} ${minY - pad} ${Math.max(1, maxX - minX + pad * 2)} ${Math.max(1, maxY - minY + pad * 2)}`}
    role="img"
    aria-label="手写笔迹缩略图"
  >
    {strokes.map((stroke) => <path
      key={stroke.id}
      d={stroke.points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point[0]},${point[1]}`).join(' ')}
      fill="none"
      stroke="#2F3A49"
      strokeWidth={Math.max(1.4, stroke.width)}
      strokeLinecap="round"
      strokeLinejoin="round"
    />)}
  </svg>;
}

/** 拟合对照：在归一化拟合空间叠画笔迹重采样（灰）与拟合曲线（蓝）。 */
function FitOverlay({ fit }: { fit: CurveFitResult }): JSX.Element {
  const ys = fit.samples.flatMap((sample) => [sample.drawn, sample.fitted]);
  const yMin = Math.min(...ys), yMax = Math.max(...ys);
  const sx = (x: number) => 10 + ((x - fit.domain[0]) / Math.max(1e-6, fit.domain[1] - fit.domain[0])) * 200;
  const sy = (v: number) => 110 - ((v - yMin) / Math.max(1e-6, yMax - yMin)) * 100;
  const pathFor = (key: 'drawn' | 'fitted') => fit.samples.map((sample, index) => `${index === 0 ? 'M' : 'L'}${sx(sample.x).toFixed(1)},${sy(sample[key]).toFixed(1)}`).join(' ');
  return <svg className={styles.fitOverlay} viewBox="0 0 220 120" role="img" aria-label="手绘曲线与拟合曲线对照">
    <line x1="10" x2="210" y1={sy(0)} y2={sy(0)} stroke="#e2e8f0" strokeWidth="0.8" />
    <path d={pathFor('drawn')} fill="none" stroke="#94a3b8" strokeWidth="1.4" />
    <path d={pathFor('fitted')} fill="none" stroke="#4f46e5" strokeWidth="1.8" />
  </svg>;
}

const LEGACY_STORAGE_KEY = 'wanxiang.canvas.v1';
const DOCK_KEY = 'wanxiang.canvas.dockHidden.v1';
const HISTORY_MAX = 60;
const HISTORY_COALESCE_MS = 400;

function canvasStorageKey(scope: string): string {
  return `${LEGACY_STORAGE_KEY}:${scope || 'guest'}`;
}

function saveLocalCanvasDoc(scope: string, doc: CanvasDoc): boolean {
  try {
    localStorage.setItem(canvasStorageKey(scope), JSON.stringify(doc));
    return true;
  } catch {
    return false;
  }
}

function workDraftKey(scope: string, workId: string): string {
  return `${canvasStorageKey(scope)}:work:${workId}`;
}

function loadWorkDraft(key: string): { revision: number; doc: CanvasDoc } | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    return Number.isInteger(draft.revision) && draft.doc
      ? { revision: draft.revision, doc: sanitizeCanvasDoc(draft.doc) }
      : null;
  } catch {
    return null;
  }
}

function storeWorkDraft(key: string, revision: number, doc: CanvasDoc): string | undefined {
  try {
    const value = JSON.stringify({ revision, doc });
    localStorage.setItem(key, value);
    return value;
  } catch {
    return undefined;
  }
}

/** 种子画布：上行 = 手动链（矩阵源→四视图+预测闸门+记录仪），中行 = 自动链（时间源→旋转器→向量场），下行 = 力学实验台。 */
function seedDoc(): CanvasDoc {
  const A = nextId('n');
  const T = nextId('n');
  const R = nextId('n');
  const P = nextId('n');
  return {
    version: 1,
    title: '我的定象坊画布',
    zoom: 1,
    nodes: [
      { id: nextId('n'), type: 'textNote', x: 70, y: 40, params: {}, text: '上面是数学链：改矩阵源，六个连着的对象同变。\n中间是自动链：时间源推着旋转器跑。\n下面是力学实验台：抛体自己跑，轨迹仪和能量表跟着动。' },
      { id: A, type: 'matrixSource', x: 70, y: 240, params: { a: 1.6, b: 0.4, c: 0.2, d: 1.2 } },
      { id: 'view_transform', type: 'transformView', x: 400, y: 100, params: {} },
      { id: 'view_det', type: 'detGauge', x: 910, y: 100, params: {} },
      { id: 'view_eig', type: 'eigRead', x: 910, y: 340, params: {} },
      { id: 'view_sq', type: 'squareView', x: 1150, y: 110, params: {} },
      { id: 'view_quiz', type: 'quiz', x: 1150, y: 350, params: {} },
      { id: 'view_spark', type: 'spark', x: 1150, y: 600, params: {} },
      { id: T, type: 'ticker', x: 90, y: 640, params: { period: 6, running: 1 } },
      { id: R, type: 'rotor', x: 340, y: 640, params: { theta: 0 } },
      { id: 'view_field', type: 'fieldView', x: 590, y: 600, params: {} },
      { id: nextId('n'), type: 'textNote', x: 70, y: 920, params: {}, text: '力学实验台：抛体源闭式解驱动，轨迹仪记下运动，能量表看着动能⇌势能守恒。' },
      { id: P, type: 'projectile', x: 70, y: 1060, params: { v0: 8, angle: 55, g: 9.8, m: 1, running: 1 } },
      { id: 'phys_trail', type: 'trailView', x: 400, y: 1060, params: {} },
      { id: 'phys_energy', type: 'energyMeter', x: 660, y: 1060, params: {} },
    ],
    wires: [
      { id: nextId('w'), from: A, to: 'view_transform' },
      { id: nextId('w'), from: A, to: 'view_det' },
      { id: nextId('w'), from: A, to: 'view_eig' },
      { id: nextId('w'), from: A, to: 'view_sq' },
      { id: nextId('w'), from: A, to: 'view_quiz' },
      { id: nextId('w'), from: A, to: 'view_spark' },
      { id: nextId('w'), from: T, to: R },
      { id: nextId('w'), from: R, to: 'view_field' },
      { id: nextId('w'), from: P, to: 'phys_trail' },
      { id: nextId('w'), from: P, to: 'phys_energy' },
    ],
    strokes: [],
  };
}

function loadDoc(scope: string): CanvasDoc | null {
  try {
    const key = canvasStorageKey(scope);
    let raw = localStorage.getItem(key);
    if (!raw && (scope === 'guest' || !scope)) {
      const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacy) {
        raw = legacy;
        try {
          localStorage.setItem(key, legacy);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        } catch {
          /* 忽略存储迁移异常 */
        }
      }
    }
    if (!raw) return null;
    const doc = JSON.parse(raw) as CanvasDoc;
    if (doc.version !== 1 || !Array.isArray(doc.nodes) || !Array.isArray(doc.wires)) return null;
    return sanitizeCanvasDoc(doc);
  } catch {
    return null;
  }
}

interface CanvasNavigationState {
  blank?: boolean;
  openBlockCreator?: boolean;
}

export function CanvasPage(): JSX.Element {
  const scope = useAccountScope();
  const status = useAccountStatus();
  if (status === 'restoring') return <p role="status">正在恢复工作空间…</p>;
  return <ScopedCanvas key={scope} scope={scope} />;
}

function ScopedCanvas({ scope }: { scope: string }): JSX.Element {
  const keys = useScopedQueryKeys();
  // Old page cleanup must always flush to the scope that owned its document.
  const scopeRef = useRef(scope);
  const [params, setParams] = useSearchParams();
  const navigationState = useLocation().state as CanvasNavigationState | null;
  const navigate = useNavigate();
  const returnOriginRef = useRef(resolveCanvasReturnOrigin(navigationState));
  const resolvedOrigin = resolveCanvasReturnOrigin(navigationState);
  if (resolvedOrigin.from !== returnOriginRef.current.from || resolvedOrigin.fromLabel !== returnOriginRef.current.fromLabel) {
    returnOriginRef.current = resolvedOrigin;
  }
  const backOrigin = returnOriginRef.current;
  const workIdParam = params.get('work');
  const templateParam = params.get('template');
  const customBlockParam = params.get('customBlock');
  const handledCustomBlock = useRef<string | null>(null);
  const blankBlockFallback = useRef<CanvasDoc | null>(null);
  const [customBlockNotice, setCustomBlockNotice] = useState('');
  const [doc, setDocRaw] = useState<CanvasDoc>(() => {
    if (navigationState?.blank === true || (customBlockParam !== null && !workIdParam)) {
      return { version: 1, title: '空白画布', zoom: 1, nodes: [], wires: [], strokes: [] };
    }
    if (templateParam) {
      try { return buildTemplateDoc(templateParam); } catch { /* fallback below */ }
    }
    return loadDoc(scope) ?? seedDoc();
  });
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteCategory, setPaletteCategory] = useState('常用');
  const [deepPaletteGroup, setDeepPaletteGroup] = useState('输入');
  const deepPaletteGroups = ['输入', '算子', '训练与更新', '观察'];
  const [lastPaletteItem, setLastPaletteItem] = useState('');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [keypadOpen, setKeypadOpen] = useState(false);
  const [customBlocks, setCustomBlocks] = useState<CustomBlockRecord[]>(() => listCustomBlocks(scope));
  const queryClient = useQueryClient();
  const refreshCustomBlocks = useCallback(async (targetScope: string = scopeRef.current) => {
    const local = listCustomBlocks(targetScope);
    if (scopeRef.current === targetScope) setCustomBlocks(local);
    try {
      const res = await blueprintsApi.list(200, targetScope);
      const cloud = res.items
        .map(cloudBlueprintToRecord)
        .filter((item): item is CustomBlockRecord => item !== null);
      if (scopeRef.current !== targetScope) return [];
      const blocks = mergeBlueprintLibraries(cloud, local);
      setCustomBlocks(blocks);
      return blocks;
    } catch {
      /* 后端不可用或未建立会话时保留本地积木库 */
      return scopeRef.current === targetScope ? local : [];
    }
  }, []);
  const syncBlockToCloud = useCallback((record: CustomBlockRecord) => {
    const targetScope = scopeRef.current;
    void blueprintsApi.save(recordToCloudBlueprintInput(record), targetScope)
      .then(() => {
        // 云端保存成功后移除临时本地副本，避免列表同时出现本地与云端两条重复记录
        removeCustomBlock(record.id, targetScope);
        void queryClient.invalidateQueries({ queryKey: keys.blueprints() });
        return refreshCustomBlocks(targetScope);
      })
      .catch(() => { /* 本地已保存，云端失败静默兜底 */ });
  }, [keys, queryClient, refreshCustomBlocks]);
  useEffect(() => { if (paletteOpen) void refreshCustomBlocks(); }, [paletteOpen, refreshCustomBlocks]);
  const [dockHidden, setDockHidden] = useState(() => {
    try { return localStorage.getItem(DOCK_KEY) === '1'; } catch { return false; }
  });
  const toggleDock = (hidden: boolean) => {
    setDockHidden(hidden);
    if (hidden) setPaletteOpen(false);
    try { localStorage.setItem(DOCK_KEY, hidden ? '1' : '0'); } catch { /* 隐私模式静默失败 */ }
  };
  const paletteButton = useRef<HTMLButtonElement>(null);
  const [activeMode, setMode] = useState<'instrument' | 'compose'>(() =>
    doc.panel && !isCalculusSandboxKind(templateParam) && !isDeepPanoramaTemplateKind(templateParam ?? '') ? 'instrument' : 'compose');
  useEffect(() => { if (paletteOpen) paletteSearch.current?.focus(); }, [paletteOpen]);
  const closePalette = () => {
    setPaletteOpen(false);
    paletteButton.current?.focus();
  };
  const paletteSearch = useRef<HTMLInputElement>(null);
  const paletteCategories = ['常用', 'AI', '我的积木', '深度学习', '高数', '408', '办公', '基础积木', '物理', '文字'];
  const commonTypes: readonly NodeType[] = ['slider', 'delayRegister', 'aiRuleBlock', 'matrixSource', 'functionSource', 'textNote',
    'dataset2dSource', 'linearOp', 'activationOp', 'matrixHeatmapView'];
  const query = paletteQuery.trim().toLowerCase();
  const visiblePaletteGroups = !query && paletteCategory === '常用' ? [{ label: '常用积木', types: commonTypes }]
    : PALETTE_GROUPS.filter(({ label }) => query || (paletteCategory === '深度学习'
      ? label === `深度学习 · ${deepPaletteGroup}` : paletteCategory === '基础积木'
        ? ['源', '变换', '视图', '学习'].includes(label) : paletteCategory === '高数'
          ? label.startsWith('高数') : paletteCategory === '物理'
            ? label.startsWith('大学物理') : paletteCategory === '办公'
              ? label.startsWith('办公') : paletteCategory === 'AI'
                ? label.startsWith('AI') : label === paletteCategory))
      .map((group) => ({ ...group, types: group.types.filter((type) =>
        `${group.label} ${NODE_DEFS[type].title} ${type}`.toLowerCase().includes(query)) }))
      .filter(({ types }) => types.length);
  const matchingCustomBlocks = query
    ? customBlocks.filter((block) => block.title.toLowerCase().includes(query))
    : paletteCategory === '我的积木' ? customBlocks : [];

  /* 工作台判定只看面板本身：任何学科只要预置了有效 panel（视图或外露参数），
     打开即进入左右停靠的仪器工作台；取消勾选「设为仪器面板」立即回到自由画布。 */
  const [tool, setTool] = useState<CanvasTool>('select');
  const [encapsulating, setEncapsulating] = useState(false);
  const [inkColor, setInkColor] = useState('#2F3A49');
  const [savedFlash, setSavedFlash] = useState(false);
  const [workId, setWorkId] = useState<string | null>(null);
  const workIdRef = useRef<string | null>(null);
  workIdRef.current = workId;
  const customBlockParamRef = useRef<string | null>(customBlockParam);
  customBlockParamRef.current = customBlockParam;
  const [cloudState, setCloudState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [publishOpen, setPublishOpen] = useState(false);
  const [activeShares, setActiveShares] = useState<Array<{ shareId: string; url: string; publishedAt?: string; forks?: number }>>([]);
  const [selectedShareId, setSelectedShareId] = useState<string | null>(null);
  const [shareBarOpen, setShareBarOpen] = useState(false);
  const shareRecoveryVersion = useRef(0);
  const [revokingShare, setRevokingShare] = useState(false);
  const [embedCopied, setEmbedCopied] = useState(false);
  const [inkReview, setInkReview] = useState<InkReviewState | null>(null);
  const [inkExpression, setInkExpression] = useState('');
  const [inkError, setInkError] = useState<string | null>(null);
  const [blockCreatorOpen, setBlockCreatorOpen] = useState(() => navigationState?.openBlockCreator === true);
  const [fitRequest, setFitRequest] = useState(0);
  const [aiComposeOpen, setAiComposeOpen] = useState(false);
  const [highlightIds, setHighlightIds] = useState<ReadonlySet<string>>(() => new Set());
  const [composeGuide, setComposeGuide] = useState<string | null>(null);
  const highlightTimer = useRef<number | null>(null);
  const followFitTimers = useRef<number[]>([]);
  const [pendingAiWire, setPendingAiWire] = useState<RuleWireRequest | null>(null);
  const [pendingAiFuse, setPendingAiFuse] = useState<RuleFuseRequest | null>(null);
  const inkResolve = useRef<((ok: boolean) => void) | null>(null);
  const [fitReview, setFitReview] = useState<FitReviewState | null>(null);
  const [fitExpressions, setFitExpressions] = useState<string[]>([]);
  const [fitError, setFitError] = useState<string | null>(null);
  const fitResolve = useRef<((ok: boolean) => void) | null>(null);
  const [histInfo, setHistInfo] = useState({ undo: 0, redo: 0 });
  const spawn = useRef(0);
  const saveTimer = useRef<number | null>(null);
  const cloudTimer = useRef<number | null>(null);
  const dirtyLocalRef = useRef(false);
  const userEditedRef = useRef(false);
  const remote = useRef<{
    id: string;
    revision: number;
    doc: CanvasDoc;
    pending?: Promise<void>;
    queuedDoc?: CanvasDoc;
    conflictBase?: number;
  }>();
  const hist = useRef<{ past: CanvasDoc[]; future: CanvasDoc[]; lastPush: number }>({ past: [], future: [], lastPush: 0 });

  const docRef = useRef(doc);
  const writeDoc = useCallback((next: CanvasDoc, markDirty = true) => {
    docRef.current = next;
    if (markDirty) dirtyLocalRef.current = true;
    setDocRaw(next);
  }, []);

  /* 连续拖动合并到同一条历史记录，文档更新函数保持纯净。 */
  const setDoc = useCallback<React.Dispatch<React.SetStateAction<CanvasDoc>>>((update) => {
    const previous = docRef.current;
    const next = typeof update === 'function' ? update(previous) : update;
    if (next === previous) return;
    userEditedRef.current = true;
    const h = hist.current;
    const now = performance.now();
    if (!h.past.length || h.future.length || now - h.lastPush > HISTORY_COALESCE_MS) {
      h.past.push(previous);
      if (h.past.length > HISTORY_MAX) h.past.shift();
      h.future = [];
      setHistInfo({ undo: h.past.length, redo: 0 });
    }
    h.lastPush = now;
    writeDoc(next);
  }, [writeDoc]);

  const undo = useCallback(() => {
    const h = hist.current;
    const previous = h.past.pop();
    if (!previous) return;
    h.future.push(docRef.current);
    h.lastPush = -Infinity;
    setHistInfo({ undo: h.past.length, redo: h.future.length });
    writeDoc(previous);
  }, [writeDoc]);

  const redo = useCallback(() => {
    const h = hist.current;
    const next = h.future.pop();
    if (!next) return;
    h.past.push(docRef.current);
    h.lastPush = -Infinity;
    setHistInfo({ undo: h.past.length, redo: h.future.length });
    writeDoc(next);
  }, [writeDoc]);

  useEffect(() => {
    const h = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const t = e.target as HTMLElement;
      if (t.closest('input,textarea,math-field,[contenteditable]')) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && e.shiftKey) { e.preventDefault(); redo(); }
      else if (k === 'z') { e.preventDefault(); undo(); }
      else if (k === 'y') { e.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [undo, redo]);

  useEffect(() => () => {
    inkResolve.current?.(false);
    inkResolve.current = null;
  }, []);

  useEffect(() => {
    if (navigationState?.blank === true && customBlockParam === null) {
      navigate('/canvas', { replace: true, state: returnOriginRef.current });
    }
  }, [navigationState, navigate, customBlockParam]);

  useEffect(() => {
    if (customBlockParam === null) {
      handledCustomBlock.current = null;
      return;
    }
    if (workIdParam || handledCustomBlock.current === customBlockParam) return;
    handledCustomBlock.current = customBlockParam;
    let cancelled = false;
    const applyResolvedBlock = (block: CustomBlockRecord | null) => {
      if (cancelled) return;
      const next: CanvasDoc = {
        version: 1,
        title: block?.title ?? '空白画布',
        zoom: 1,
        wires: [],
        strokes: [],
        nodes: block ? [instantiateCustomBlock(block, 240, 160)] : [],
      };
      const present = docRef.current;
      const previous = present.nodes.length || present.strokes.length ? present : loadDoc(scopeRef.current);
      const history = previous && (previous.nodes.length || previous.strokes.length) ? [previous] : [];
      setWorkId(null);
      remote.current = undefined;
      hist.current = { past: history, future: [], lastPush: -Infinity };
      setHistInfo({ undo: history.length, redo: 0 });
      setCloudState('idle');
      setMode('compose');
      setCustomBlockNotice(block ? '' : '未找到这块积木，已打开空白画布。');
      blankBlockFallback.current = block ? null : next;
      writeDoc(next, Boolean(block));
      if (block) {
        saveLocalCanvasDoc(scopeRef.current, next);
        dirtyLocalRef.current = false;
      }
      setParams((prev) => {
        const clean = new URLSearchParams(prev);
        clean.delete('customBlock');
        clean.delete('template');
        return clean;
      }, { replace: true, state: null });
    };

    const localMatch = listCustomBlocks(scopeRef.current).find((item) => item.id === customBlockParam) ?? null;
    if (localMatch) {
      applyResolvedBlock(localMatch);
    } else {
      void blueprintsApi.list(200, scopeRef.current)
        .then((res) => {
          if (cancelled) return;
          const cloud = res.items
            .map(cloudBlueprintToRecord)
            .filter((item): item is CustomBlockRecord => item !== null);
          setCustomBlocks(mergeBlueprintLibraries(cloud, listCustomBlocks(scopeRef.current)));
          const found = cloud.find((item) => item.id === customBlockParam) ?? null;
          applyResolvedBlock(found);
        })
        .catch(() => {
          applyResolvedBlock(null);
        });
    }
    return () => { cancelled = true; };
  }, [customBlockParam, workIdParam, writeDoc, setParams]);

  /* 历史分享恢复：重新打开已保存作品时查询全部仍未撤销的分享链接，避免刷新后失去管理与撤销入口。 */
  useEffect(() => {
    const wid = workId ?? workIdParam;
    if (!wid) {
      setActiveShares([]);
      setSelectedShareId(null);
      setShareBarOpen(false);
      return;
    }
    let dead = false;
    const version = shareRecoveryVersion.current;
    worksApi.sharesForWork(wid, scope)
      .then((res) => {
        if (dead || version !== shareRecoveryVersion.current || useAccountSessionStore.getState().scope !== scope) return;
        const recovered = res.shares.map((item) => ({
          shareId: item.share_id,
          url: `${window.location.origin}/work-shares/${item.share_id}`,
          publishedAt: item.published_at,
          forks: item.forks,
        }));
        setActiveShares(recovered);
        setSelectedShareId(recovered[0]?.shareId ?? null);
        setShareBarOpen(recovered.length > 0);
      })
      .catch(() => { /* 分享恢复失败不影响画布编辑 */ });
    return () => { dead = true; };
  }, [workId, workIdParam, scope]);

  /* 指定模板（?template=<kind>）：客户端直接构造，不向「我的作品」自动建档 */
  useEffect(() => {
    if (!templateParam || workIdParam || customBlockParam !== null) return;
    try {
      const next = buildTemplateDoc(templateParam);
      setWorkId(null);
      remote.current = undefined;
      hist.current = { past: [], future: [], lastPush: 0 };
      setHistInfo({ undo: 0, redo: 0 });
      setMode(next.panel && !isCalculusSandboxKind(templateParam) && !isDeepPanoramaTemplateKind(templateParam) ? 'instrument' : 'compose');
      writeDoc(next);
    } catch {
      /* 忽略未知模板名 */
    }
  }, [templateParam, workIdParam, customBlockParam, writeDoc]);

  /* 指定作品（?work=wk_id / fork 后跳转）：从后端装载（若当前内存已对齐同一 workId 则跳过，保留撤销栈） */
  useEffect(() => {
    if (!workIdParam) return;
    if (remote.current?.id === workIdParam) return;
    let dead = false;
    worksApi.get(workIdParam, scope).then((res) => {
      if (dead) return;
      const serverDoc = sanitizeCanvasDoc(res.document);
      const draft = loadWorkDraft(workDraftKey(scope, res.work_id));
      const conflict = draft && draft.revision !== res.revision ? draft.revision : undefined;
      const d = draft?.doc ?? serverDoc;
      setWorkId(res.work_id);
      remote.current = { id: res.work_id, revision: res.revision, doc: serverDoc, conflictBase: conflict };
      hist.current = { past: [], future: [], lastPush: 0 };
      setMode(d.panel && !d.nodes.some((node) => node.type === 'deepStage') ? 'instrument' : 'compose');
      setHistInfo({ undo: 0, redo: 0 });
      setCloudState(conflict !== undefined ? 'error' : draft ? 'idle' : 'saved');
      setSavedFlash(!draft);
      writeDoc(d, Boolean(draft));
    }).catch(() => {
      if (!dead) window.alert('定象坊作品加载失败（可能已删除或不属于你），已保留本地画布。');
    });
    return () => { dead = true; };
  }, [workIdParam, scope, writeDoc]);

  /* 防抖持久化：localStorage 永远兜底 */
  useEffect(() => {
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    if (doc === blankBlockFallback.current || (customBlockParam !== null && !workIdParam)) {
      dirtyLocalRef.current = false;
      return;
    }
    if (!dirtyLocalRef.current && !userEditedRef.current) return;
    setSavedFlash(false);
    dirtyLocalRef.current = true;
    const targetScope = scopeRef.current;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      if (saveLocalCanvasDoc(targetScope, doc)) {
        dirtyLocalRef.current = false;
        setSavedFlash(true);
      }
    }, 450);
    return () => { if (saveTimer.current !== null) window.clearTimeout(saveTimer.current); };
  }, [doc, customBlockParam, workIdParam]);

  const saveExisting = useCallback((id: string, snapshot: CanvasDoc, keepalive = false): Promise<void> => {
    const record = remote.current;
    if (!record || record.id !== id) return Promise.reject(new Error('作品尚未载入'));
    if (record.queuedDoc === snapshot && record.pending) return record.pending;
    if (!record.pending && record.doc === snapshot) return Promise.resolve();
    const targetScope = scopeRef.current;
    const key = workDraftKey(targetScope, id);
    storeWorkDraft(key, record.conflictBase ?? record.revision, snapshot);
    if (record.conflictBase !== undefined || useAccountSessionStore.getState().scope !== targetScope) {
      return Promise.resolve();
    }

    record.queuedDoc = snapshot;
    const send = async () => {
      const storedDraft = record.queuedDoc === snapshot ? storeWorkDraft(key, record.revision, snapshot) : undefined;
      if (record.doc !== snapshot) {
        const saved = await worksApi.save(id, record.revision, snapshot, snapshot.title, keepalive, targetScope);
        record.revision = saved.revision;
        record.doc = snapshot;
      }
      try {
        if (storedDraft && localStorage.getItem(key) === storedDraft) localStorage.removeItem(key);
      } catch { /* The server has confirmed the save. */ }
    };
    const save = record.pending ? record.pending.catch(() => {}).then(send) : send();
    record.pending = save;
    setCloudState('saving');
    const finish = (state: 'saved' | 'error') => {
      if (record.pending !== save) return;
      record.pending = undefined;
      record.queuedDoc = undefined;
      if (remote.current === record) setCloudState(state);
    };
    void save.then(() => finish('saved'), () => finish('error'));
    return save;
  }, []);

  const confirmWorkRecovery = useCallback(() => {
    const record = remote.current;
    if (record?.conflictBase === undefined) return true;
    if (!window.confirm('云端作品已有更新。要用当前恢复的本地草稿覆盖云端版本吗？')) return false;
    record.conflictBase = undefined;
    return true;
  }, []);

  /* 云端同步：作品已建档后，改动静默回写（乐观锁；冲突只提示不覆盖） */
  useEffect(() => {
    const record = remote.current;
    if (!workId || record?.id !== workId || (!record.pending && record.doc === doc)) return;
    cloudTimer.current = window.setTimeout(() => {
      cloudTimer.current = null;
      void saveExisting(workId, doc).catch(() => {});
    }, 800);
    return () => { if (cloudTimer.current !== null) window.clearTimeout(cloudTimer.current); };
  }, [doc, saveExisting, workId]);

  /* 卸载与页面隐藏时补做防抖持久化 flush（独立于 [doc] 依赖，不破坏正常防抖） */
  useEffect(() => {
    const flush = (pageLeaving: boolean) => {
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      if (cloudTimer.current !== null) {
        window.clearTimeout(cloudTimer.current);
        cloudTimer.current = null;
      }
      const latest = docRef.current;
      if (dirtyLocalRef.current) {
        if (latest !== blankBlockFallback.current && !(customBlockParamRef.current !== null && !workIdRef.current)) {
          if (saveLocalCanvasDoc(scopeRef.current, latest)) {
            dirtyLocalRef.current = false;
            setSavedFlash(true);
          }
        }
      }
      const wid = workIdRef.current;
      if (wid && remote.current?.id === wid) void saveExisting(wid, latest, pageLeaving).catch(() => {});
    };
    const onPageHide = () => flush(true);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush(true);
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      flush(false);
    };
  }, [saveExisting]);

  const addNode = useCallback((type: NodeType, x?: number, y?: number) => {
    spawn.current += 1;
    const offset = spawn.current * 34;
    const node = createCanvasNode(type, x ?? 110 + offset, y ?? 120 + offset);
    setDoc((d) => ({ ...d, nodes: [...d.nodes, node] }));
  }, [setDoc]);

  const addPaletteNode = (node: CanvasDoc['nodes'][number]) => {
    setDoc((current) => {
      const width = node.w ?? NODE_DEFS[node.type].width;
      let x = node.x;
      let y = node.y;
      // 连续从积木库添加时按完整节点宽度与高度避让，避免遮住前一个节点的输出端口
      for (let guard = 0; guard < 12; guard += 1) {
        const hit = current.nodes.find((other) => {
          const otherW = other.w ?? NODE_DEFS[other.type].width;
          return x < other.x + otherW + 24 && x + width + 24 > other.x && Math.abs(other.y - y) < 160;
        });
        if (!hit) break;
        const hitW = hit.w ?? NODE_DEFS[hit.type].width;
        x = hit.x + hitW + 44;
        if (x > node.x + 760) {
          x = node.x;
          y += 190;
        }
      }
      return { ...current, nodes: [...current.nodes, { ...node, x, y }] };
    });
  };

  const clearInk = useCallback(() => {
    setDoc((d) => ({ ...d, strokes: [] }));
  }, [setDoc]);

  const saveRuleBlueprint = useCallback((
    payload: AiRuleBlockPayload, params?: Record<string, number>, text?: string, overwriteId?: string,
  ) => {
    try {
      const targetScope = scopeRef.current;
      const saved = saveCustomAiRuleBlock(payload.title, payload, params, text, targetScope,
        overwriteId ? { overwriteId } : {});
      setCustomBlocks((prev) => mergeBlueprintLibraries(prev.filter((b) => b.source === 'cloud'), listCustomBlocks(targetScope)));
      syncBlockToCloud(saved);
    } catch {
      setCustomBlockNotice('画布已更新，但写入我的积木库失败。');
    }
  }, [syncBlockToCloud]);

  const applyExperiment = useCallback((next: CanvasDoc, message: string, savedRules: AiRuleBlockPayload[] = []) => {
    const previousIds = new Set(docRef.current.nodes.map((node) => node.id));
    const addedIds = next.nodes.filter((node) => !previousIds.has(node.id)).map((node) => node.id);
    hist.current.lastPush = -Infinity;
    setDoc(next);
    hist.current.lastPush = -Infinity;
    setMode('compose');
    setFitRequest((count) => count + 1);
    // 视图卡片的帧内容会异步撑高节点，待布局稳定后再自适应两次，保证底部工具条不压节点。
    for (const timer of followFitTimers.current) window.clearTimeout(timer);
    followFitTimers.current = [600, 1400].map((delay) => window.setTimeout(
      () => setFitRequest((count) => count + 1),
      delay,
    ));
    setCustomBlockNotice(message);
    if (addedIds.length) {
      setHighlightIds(new Set(addedIds));
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => {
        highlightTimer.current = null;
        setHighlightIds(new Set());
      }, 2200);
    }
    const firstSlider = next.nodes.find((node) => node.type === 'slider');
    setComposeGuide(firstSlider ? (firstSlider.text?.trim() || '滑杆') : null);
    for (const payload of savedRules) saveRuleBlueprint(payload);
  }, [setDoc, saveRuleBlueprint]);

  useEffect(() => () => {
    if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
    for (const timer of followFitTimers.current) window.clearTimeout(timer);
  }, []);

  const fitExperimentZoom = useCallback((zoom: number) => {
    const current = docRef.current;
    if (current.zoom !== zoom) writeDoc({ ...current, zoom });
  }, [writeDoc]);
  const arrangeTemplate = useCallback<React.Dispatch<React.SetStateAction<CanvasDoc>>>((update) => {
    const current = docRef.current;
    const next = typeof update === 'function' ? update(current) : update;
    if (next !== current) writeDoc(next);
  }, [writeDoc]);

  const insertCreatedBlockAndCompose = useCallback((
    payload: AiRuleBlockPayload, params: Record<string, number>, text: string, saveToLibrary: boolean,
    options?: { overwriteBlockId?: string },
  ) => {
    const next = applyComposePlan(docRef.current, buildStarterExperimentForRule(payload, params, text),
      NODE_DEFS, nodePorts, createCanvasNode, { forgedPayloads: new Map([['rule', payload]]) });
    applyExperiment(next.doc, `已插入「${payload.title}」并配好 ${next.addedNodeIds.length - 1} 块关联积木与 ${next.addedWireCount} 条连线（支持 Ctrl+Z 撤销）`);
    if (saveToLibrary) saveRuleBlueprint(payload, params, text, options?.overwriteBlockId);
    setBlockCreatorOpen(false);
  }, [applyExperiment, saveRuleBlueprint]);

  const insertCreatedBlock = useCallback((
    payload: AiRuleBlockPayload,
    params: Record<string, number>,
    text: string,
    saveToLibrary: boolean,
    wire?: RuleWireRequest,
    fuse?: { request: RuleFuseRequest; keepOriginals: boolean },
    options?: { overwriteBlockId?: string },
  ) => {
    if (saveToLibrary) saveRuleBlueprint(payload, params, text, options?.overwriteBlockId);
    const offset = (spawn.current % 6) * 28;
    spawn.current += 1;
    const node = {
      id: nextId('n'),
      type: 'aiRuleBlock' as const,
      x: 120 + offset,
      y: 120 + offset,
      params: { ...defaultAiRuleParams(payload), ...params },
      payload: serializeAiRulePayload(payload),
      text,
    };
    setMode('compose');
    if (fuse) fuse.request.apply(node, fuse.keepOriginals);
    else if (wire) wire.insert(node);
    else setDoc((current) => ({ ...current, nodes: [...current.nodes, node] }));
    setBlockCreatorOpen(false);
    setPendingAiWire(null);
    setPendingAiFuse(null);
  }, [setDoc, saveRuleBlueprint]);

  const exportBlueprintsJson = useCallback((blocks: readonly CustomBlockRecord[], filename?: string) => {
    if (!blocks.length) {
      window.alert('当前没有可导出的蓝图积木。');
      return;
    }
    const pkg = exportBlueprintPackage(blocks);
    const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filename || 'wanxiang-blueprints'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const importBlueprintsFromFile = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const imported = parseBlueprintPackage(text);
      importCustomBlocksLocal(imported, scopeRef.current);
      for (const item of imported) {
        try {
          await blueprintsApi.save(recordToCloudBlueprintInput(item), scopeRef.current);
          removeCustomBlock(item.id, scopeRef.current);
        } catch {
          /* 云端离线时本地导入已成功 */
        }
      }
      void queryClient.invalidateQueries({ queryKey: keys.blueprints() });
      await refreshCustomBlocks(scopeRef.current);
      setCustomBlockNotice(`已导入 ${imported.length} 个蓝图积木到「我的积木库」。`);
      window.setTimeout(() => setCustomBlockNotice(''), 3200);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : '导入蓝图失败');
    }
  }, [keys, queryClient, refreshCustomBlocks]);

  const deleteCustomBlock = useCallback(async (block: CustomBlockRecord) => {
    removeCustomBlock(block.id, scopeRef.current);
    if (block.source === 'cloud') {
      try {
        await blueprintsApi.remove(block.id, scopeRef.current);
      } catch {
        /* 忽略云端删除异常 */
      }
    }
    void queryClient.invalidateQueries({ queryKey: keys.blueprints() });
    await refreshCustomBlocks(scopeRef.current);
  }, [keys, queryClient, refreshCustomBlocks]);

  const newCanvas = useCallback(() => {
    if (!window.confirm('新建空白画布？这会替换当前本地草稿。')) return;
    spawn.current = 0;
    setWorkId(null);
    setActiveShares([]);
    setSelectedShareId(null);
    setShareBarOpen(false);
    hist.current = { past: [], future: [], lastPush: 0 };
    remote.current = undefined;
    setHistInfo({ undo: 0, redo: 0 });
    setMode('compose');
    setCloudState('idle');
    setPaletteOpen(false);
    writeDoc({ version: 1, title: '空白画布', nodes: [], wires: [], strokes: [], zoom: 1 });
    navigate('/canvas', { replace: true, state: returnOriginRef.current });
  }, [navigate, writeDoc]);

  const exportJson = useCallback(() => {
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${doc.title || 'wanxiang-canvas'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [doc]);

  /* 保存到定象坊：未建档 → create（同步将 URL 切至 ?work=<id> 且保留撤销栈）；已建档 → 立即 PATCH 一次 */
  const saveToWorkshop = useCallback(async () => {
    if (!confirmWorkRecovery()) return;
    const targetScope = scopeRef.current;
    try {
      setCloudState('saving');
      if (!workId) {
        const res = await worksApi.create(doc, undefined, targetScope);
        if (useAccountSessionStore.getState().scope !== targetScope) return;
        remote.current = { id: res.work_id, revision: res.revision, doc };
        workIdRef.current = res.work_id;
        setWorkId(res.work_id);
        navigate(`/canvas?work=${encodeURIComponent(res.work_id)}`, { replace: true, state: returnOriginRef.current });
      } else {
        if (cloudTimer.current !== null) window.clearTimeout(cloudTimer.current);
        await saveExisting(workId, doc);
      }
      if (useAccountSessionStore.getState().scope !== targetScope) return;
      void queryClient.invalidateQueries({ queryKey: keys.works() });
      setCloudState('saved');
      setCustomBlockNotice('已保存到我的作品。');
      window.setTimeout(() => setCustomBlockNotice((cur) => (cur === '已保存到我的作品。' ? '' : cur)), 2500);
    } catch {
      setCloudState('error');
      if (useAccountSessionStore.getState().scope === targetScope) {
        window.alert('保存到定象坊失败。请检查连接；如遇版本冲突，可重新打开作品恢复本地草稿。');
      }
    }
  }, [confirmWorkRecovery, doc, keys, navigate, queryClient, saveExisting, workId]);

  /* 发布：先确保已建档，再生成快照分享链接 */
  const publish = useCallback(async (options?: ListingOptions) => {
    const targetScope = scopeRef.current;
    if (doc.nodes.length === 0 && doc.strokes.length === 0) {
      if (!window.confirm('当前画布还没有任何积木或笔迹，确定要发布空白作品吗？')) return;
    }
    if (!confirmWorkRecovery()) return;
    let wid = workId;
    if (!wid) {
      const res = await worksApi.create(doc, undefined, targetScope);
      if (useAccountSessionStore.getState().scope !== targetScope) return;
      wid = res.work_id;
      remote.current = { id: wid, revision: res.revision, doc };
      workIdRef.current = wid;
      setWorkId(wid);
      setCloudState('saved');
      navigate(`/canvas?work=${encodeURIComponent(wid)}`, { replace: true, state: returnOriginRef.current });
    } else {
      if (cloudTimer.current !== null) window.clearTimeout(cloudTimer.current);
      await saveExisting(wid, doc);
      setCloudState('saved');
    }
    void queryClient.invalidateQueries({ queryKey: keys.works() });
    const pub = await worksApi.publish(wid, options, targetScope);
    if (useAccountSessionStore.getState().scope !== targetScope) return;
    if (options) void queryClient.invalidateQueries({ queryKey: ['plaza'] });
    const url = `${window.location.origin}${pub.share_url}`;
    shareRecoveryVersion.current += 1;
    const created = { shareId: pub.share_id, url, publishedAt: pub.published_at, forks: 0 };
    setActiveShares((prev) => [created, ...prev.filter((item) => item.shareId !== pub.share_id)]);
    setSelectedShareId(pub.share_id);
    setShareBarOpen(true);
    setEmbedCopied(false);
    try { await navigator.clipboard.writeText(url); } catch { /* 剪贴板不可用时展示链接即可 */ }
  }, [confirmWorkRecovery, doc, keys, navigate, saveExisting, workId, queryClient]);

  const activeShare = activeShares.find((item) => item.shareId === selectedShareId) ?? activeShares[0] ?? null;
  const activeEmbedUrl = activeShare && doc.panel ? (() => {
    const embed = new URL(activeShare.url);
    embed.searchParams.set('embed', '1');
    return embed.href;
  })() : undefined;

  const revokeCurrentShare = useCallback(async () => {
    if (!activeShare || revokingShare) return;
    if (!window.confirm('撤销后该分享链接与关联广场展示将立即失效，画布原作不受影响。确定撤销吗？')) return;
    setRevokingShare(true);
    try {
      await worksApi.unshare(activeShare.shareId);
      void queryClient.invalidateQueries({ queryKey: ['plaza'] });
      shareRecoveryVersion.current += 1;
      const remaining = activeShares.filter((item) => item.shareId !== activeShare.shareId);
      setActiveShares(remaining);
      setSelectedShareId(remaining[0]?.shareId ?? null);
      if (remaining.length === 0) setShareBarOpen(false);
      setEmbedCopied(false);
      setCustomBlockNotice(
        remaining.length > 0
          ? `已撤销该分享链接，该作品还有 ${remaining.length} 条历史有效链接。`
          : '已撤销该分享链接。',
      );
      window.setTimeout(() => setCustomBlockNotice((cur) => (cur.startsWith('已撤销该分享链接') ? '' : cur)), 2800);
    } catch (cause) {
      window.alert(`撤销分享链接失败：${errorMessage(cause)}`);
    } finally {
      setRevokingShare(false);
    }
  }, [activeShare, activeShares, queryClient, revokingShare]);

  const recognizeInk = useCallback(async (strokes: InkStroke[]): Promise<boolean> => {
    try {
      const result = await extractInkFormula({
        strokes: strokes.map((stroke) => ({ points: stroke.points, width: stroke.width })),
      });
      if (!result.supported || !result.latex) {
        window.alert(result.reason || '没有从选中的笔迹中识别出公式。');
        return false;
      }
      inkResolve.current?.(false);
      const nodeType: InkNodeType = result.node_type ?? (result.expression ? 'functionSource' : 'latexNote');
      setInkReview({
        strokes,
        latex: result.latex,
        nodeType,
        expression: result.expression ?? '',
        matrix: result.matrix ?? undefined,
        note: result.note,
      });
      setInkExpression(result.expression ?? '');
      setInkError(null);
      return await new Promise<boolean>((resolve) => { inkResolve.current = resolve; });
    } catch (cause) {
      window.alert(`识别失败：${errorMessage(cause)}`);
      return false;
    }
  }, []);

  const cancelInkReview = useCallback(() => {
    setInkReview(null);
    setInkError(null);
    inkResolve.current?.(false);
    inkResolve.current = null;
  }, []);

  const materializeInk = useCallback(() => {
    if (!inkReview) return;
    const expression = inkExpression.trim();
    if (inkReview.nodeType === 'functionSource') {
      if (!expression) {
        setInkError('函数表达式不能为空。');
        return;
      }
      try {
        compileExpression(expression, ['x', 'a', 'b', 'c']);
      } catch (cause) {
        setInkError(`表达式无法解析：${cause instanceof Error ? cause.message : String(cause)}`);
        return;
      }
    }
    const points = inkReview.strokes.flatMap((stroke) => stroke.points);
    const x = clamp(Math.min(...points.map((point) => point[0])), 20, 1300);
    const y = clamp(Math.max(...points.map((point) => point[1])) + 30, 20, 960);
    const ids = new Set(inkReview.strokes.map((stroke) => stroke.id));
    const matrix = inkReview.matrix;
    const nodeType = inkReview.nodeType === 'matrixSource' && !matrix ? 'latexNote' : inkReview.nodeType;
    setDoc((previous) => {
      const nodes = [...previous.nodes];
      const wires = [...previous.wires];
      nodes.push({ id: nextId('n'), type: 'latexNote', x, y, params: {}, text: inkReview.latex });
      if (nodeType === 'functionSource') {
        const sourceId = nextId('n');
        nodes.push({ id: sourceId, type: 'functionSource', x, y: y + 170, params: { a: 1, b: 0, c: 0 }, text: expression });
        const plotId = nextId('n');
        nodes.push({ id: plotId, type: 'functionPlot', x: x + 320, y: y + 170, params: { min: -5, max: 5, x: 0 } });
        wires.push({ id: nextId('w'), from: sourceId, to: plotId });
      } else if (nodeType === 'matrixSource' && matrix) {
        const sourceId = nextId('n');
        nodes.push({ id: sourceId, type: 'matrixSource', x, y: y + 170, params: { ...matrix } });
        const views: { type: NodeType; x: number; y: number }[] = [
          { type: 'transformView', x: x + 280, y: y + 170 },
          { type: 'detGauge', x: x + 720, y: y + 170 },
          { type: 'eigRead', x: x + 720, y: y + 420 },
          { type: 'squareView', x: x + 280, y: y + 420 },
        ];
        for (const view of views) {
          const id = nextId('n');
          nodes.push({ id, type: view.type, x: view.x, y: view.y, params: {} });
          wires.push({ id: nextId('w'), from: sourceId, to: id });
        }
      }
      return { ...previous, nodes, wires, strokes: previous.strokes.filter((stroke) => !ids.has(stroke.id)) };
    });
    setInkReview(null);
    setInkError(null);
    inkResolve.current?.(true);
    inkResolve.current = null;
  }, [inkExpression, inkReview, setDoc]);

  /** 手绘曲线 → 表达式：纯前端最小二乘拟合，不发请求、不调模型；失败的笔迹保留并说明原因。 */
  const recognizeCurves = useCallback(async (strokes: InkStroke[]): Promise<boolean> => {
    const entries = strokes.map((stroke) => {
      const outcome = fitFreehandCurve({ points: stroke.points });
      return outcome.fit ? { stroke, fit: outcome.fit } : { stroke, reason: outcome.reason ?? '无法拟合为表达式。' };
    });
    if (!entries.some((entry) => entry.fit)) {
      window.alert(entries.map((entry) => entry.reason).filter(Boolean).join('\n') || '没有可拟合的曲线。');
      return false;
    }
    fitResolve.current?.(false);
    setFitReview({ entries });
    setFitExpressions(entries.map((entry) => entry.fit?.source ?? ''));
    setFitError(null);
    return await new Promise<boolean>((resolve) => { fitResolve.current = resolve; });
  }, []);

  const cancelFitReview = useCallback(() => {
    setFitReview(null);
    setFitError(null);
    fitResolve.current?.(false);
    fitResolve.current = null;
  }, []);

  const materializeFit = useCallback(() => {
    if (!fitReview) return;
    const accepted = fitReview.entries.map((entry, index) => ({
      entry,
      expression: (fitExpressions[index] ?? '').trim(),
    })).filter((item) => item.entry.fit && item.expression);
    if (!accepted.length) {
      setFitError('没有可采纳的拟合结果。');
      return;
    }
    for (const { expression } of accepted) {
      try {
        compileExpression(expression, ['x']);
      } catch (cause) {
        setFitError(`表达式「${expression}」无法解析：${cause instanceof Error ? cause.message : String(cause)}`);
        return;
      }
    }
    const consumed = new Set(accepted.map((item) => item.entry.stroke.id));
    setDoc((previous) => {
      const nodes = [...previous.nodes];
      const wires = [...previous.wires];
      let row = 0;
      for (const { entry, expression } of accepted) {
        const pts = entry.stroke.points;
        const x = clamp(Math.min(...pts.map((p) => p[0])), 20, 2000);
        const y = clamp(Math.max(...pts.map((p) => p[1])) + 40 + row * 230, 20, 1200);
        row += 1;
        const sourceId = nextId('n');
        nodes.push({ id: sourceId, type: 'functionSource', x, y, params: { a: 1, b: 0, c: 0 }, text: expression });
        const plotId = nextId('n');
        const [d0, d1] = entry.fit!.domain;
        nodes.push({ id: plotId, type: 'functionPlot', x: x + 320, y, params: { min: d0, max: d1, x: 0 } });
        wires.push({ id: nextId('w'), from: sourceId, to: plotId });
      }
      return { ...previous, nodes, wires, strokes: previous.strokes.filter((stroke) => !consumed.has(stroke.id)) };
    });
    setFitReview(null);
    setFitError(null);
    fitResolve.current?.(true);
    fitResolve.current = null;
  }, [fitExpressions, fitReview, setDoc]);

  return (
    <div className={styles.page}>
      <header className={styles.toolbar}>
        <div className={styles.identity}>
          <Link
            className={styles.backLink}
            to={backOrigin.from}
            state={backOrigin.restoreScroll ? { restoreScroll: true } : undefined}
            title={`${backOrigin.fromLabel.replace(/^←\s*/, '')}（${backOrigin.from}）`}
          >
            {backOrigin.fromLabel}
          </Link>
          <input className={styles.title} value={doc.title} title={doc.title} spellCheck={false} aria-label="画布标题"
            onChange={(e) => setDoc((d) => ({ ...d, title: e.target.value }))} />
          <span role="status" className={styles.savepill} data-state={cloudState === 'error' ? 'error' : savedFlash && cloudState !== 'saving' ? 'saved' : 'busy'}>
            {cloudState === 'error' ? '同步失败' : !savedFlash || cloudState === 'saving' ? '同步中' : '已保存'}
          </span>
        </div>
        <div className={styles.modes} role="group" aria-label="画布模式">
          <button type="button" aria-pressed={activeMode === 'compose'} onClick={() => setMode('compose')}><span aria-hidden="true">▦ </span>编辑态</button>
          <button type="button" aria-pressed={activeMode === 'instrument'} onClick={() => { setMode('instrument'); setPaletteOpen(false); setEncapsulating(false); setComposeGuide(null); }}><span aria-hidden="true">◉ </span>交互仪器态</button>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.tbtn} disabled={!histInfo.undo} aria-label="撤销" title="撤销 (Ctrl+Z)" onClick={undo}>↶</button>
          <button type="button" className={styles.tbtn} disabled={!histInfo.redo} aria-label="重做" title="重做 (Ctrl+Shift+Z)" onClick={redo}>↷</button>
          <button type="button" className={styles.tbtn} onClick={() => setBlockCreatorOpen(true)}>＋ 创建积木</button>
          <button
            type="button"
            className={styles.tbtn}
            aria-haspopup="dialog"
            onClick={() => { setPaletteOpen(false); setAiComposeOpen(true); }}
            title="让 AI 复用或现造积木搭建实验，也可给当前画布自动连线"
          >
            ✨ AI 搭实验
          </button>
          <button type="button" className={styles.tbtn} aria-pressed={encapsulating}
            title="点选或框选至少两块积木。默认编辑时也可按住 Shift 多选。"
            onClick={() => { setMode('compose'); setTool('select'); setEncapsulating(!encapsulating); }}>封装</button>
          <button type="button" className={styles.tbtn} disabled={cloudState === 'saving'} onClick={() => void saveToWorkshop()}>保存到定象坊</button>
          <button type="button" className={styles.tbtn + ' ' + styles.primary} onClick={() => setPublishOpen(true)}>发布 / 嵌入通文册</button>
          <details className={styles.menu}>
            <summary className={styles.tbtn} aria-label="更多操作">···</summary>
            <div className={styles.menuItems} onClick={(e) => { if ((e.target as HTMLElement).closest('button')) e.currentTarget.closest('details')?.removeAttribute('open'); }}>
              {activeShares.length > 0 ? (
                <button type="button" onClick={() => setShareBarOpen(true)}>
                  管理已发布链接（{activeShares.length}）
                </button>
              ) : null}
              <button type="button" onClick={exportJson}>导出 JSON</button>
              <button type="button" onClick={newCanvas}>新建空白画布</button>
              <button type="button" onClick={() => {
                if (!window.confirm('恢复默认内容？可用撤销恢复当前编辑。')) return;
                setDoc(templateParam ? buildTemplateDoc(templateParam) : remote.current?.doc ?? seedDoc());
              }}>恢复默认</button>
            </div>
          </details>
        </div>
      </header>

      {publishOpen && <PublishDialog onClose={() => setPublishOpen(false)} onPublish={publish} />}
      {shareBarOpen && activeShare && (
        <div className={styles.sharebar} role="status">
          <span>{activeShares.length > 1 ? `已发布（共 ${activeShares.length} 条有效链接）` : '画布已发布'}</span>
          {activeShares.length > 1 ? (
            <select
              aria-label="选择已发布的分享链接"
              className={styles.tbtn}
              value={activeShare.shareId}
              onChange={(e) => {
                setSelectedShareId(e.target.value);
                setEmbedCopied(false);
              }}
            >
              {activeShares.map((item, idx) => (
                <option key={item.shareId} value={item.shareId}>
                  {idx === 0 ? '最新 · ' : `历史 #${idx + 1} · `}
                  {item.publishedAt ? new Date(item.publishedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : item.shareId.slice(0, 10)}
                </option>
              ))}
            </select>
          ) : null}
          <a href={activeShare.url} target="_blank" rel="noreferrer">打开分享</a>
          {activeEmbedUrl && <>
            <a href={activeEmbedUrl} target="_blank" rel="noreferrer">预览嵌入</a>
            <button type="button" className={styles.tbtn} onClick={async () => {
              const markup = '<iframe title="定象坊交互仪器" src="' + activeEmbedUrl + '" width="100%" height="720" loading="lazy"></iframe>';
              try { await navigator.clipboard.writeText(markup); setEmbedCopied(true); }
              catch { window.prompt('复制嵌入代码', markup); }
            }}>{embedCopied ? '嵌入代码已复制' : '复制嵌入代码'}</button>
          </>}
          <button type="button" className={styles.tbtn} disabled={revokingShare} onClick={() => void revokeCurrentShare()}>
            {revokingShare ? '撤销中…' : '撤销此链接'}
          </button>
          <button type="button" className={styles.tbtn} onClick={() => setShareBarOpen(false)}>关闭</button>
        </div>
      )}

      {customBlockNotice && <div className={styles.sharebar} role="status">
        <span>{customBlockNotice}</span>
        <button type="button" onClick={() => setCustomBlockNotice('')} aria-label="关闭提示">×</button>
      </div>}

      {composeGuide && activeMode === 'compose' && <div className={`${styles.sharebar} ${styles.composeGuide}`} role="status" aria-label="实验引导">
        <span>实验已搭好 · 拖动「{composeGuide}」观察实时变化</span>
        <button type="button" className={styles.tbtn} onClick={() => { setMode('instrument'); setComposeGuide(null); }}>
          切换至交互仪器态 →
        </button>
        <button type="button" className={styles.tbtn} onClick={() => setComposeGuide(null)} aria-label="关闭实验引导">×</button>
      </div>}

      <BlockCreatorModal
        open={blockCreatorOpen}
        customBlocks={customBlocks}
        onInsertAndCompose={insertCreatedBlockAndCompose}
        onClose={() => setBlockCreatorOpen(false)}
        onInsert={(payload, draftParams, text, saveToLibrary, options) =>
          insertCreatedBlock(payload, draftParams, text, saveToLibrary, undefined, undefined, options)}
      />
      {pendingAiWire && <BlockCreatorModal
        open upstreamContext={pendingAiWire.context}
        customBlocks={customBlocks}
        onClose={() => setPendingAiWire(null)}
        onInsert={(payload, draftParams, text, saveToLibrary, options) =>
          insertCreatedBlock(payload, draftParams, text, saveToLibrary, pendingAiWire, undefined, options)}
      />}
      {pendingAiFuse && <BlockCreatorModal
        open fuseContext={pendingAiFuse.context}
        customBlocks={customBlocks}
        onClose={() => setPendingAiFuse(null)}
        onInsert={(payload, draftParams, text, saveToLibrary, options) =>
          insertCreatedBlock(payload, draftParams, text, saveToLibrary, undefined, {
            request: pendingAiFuse,
            keepOriginals: Boolean(options?.keepOriginals),
          }, options)}
      />}

      {inkReview ? (
        <div className={styles.inkReview} role="dialog" aria-modal="true" aria-label="核对手写识别结果">
          <div className={styles.inkReviewCard}>
            <h3>核对手写识别结果</h3>
            <div className={styles.inkReviewBody}>
              <InkThumbnail strokes={inkReview.strokes} />
              <div className={styles.inkReviewMeta}>
                <span>识别 LaTeX</span>
                <code>{inkReview.latex}</code>
                {inkReview.nodeType === 'functionSource' ? (
                  <label>函数表达式 f(x)
                    <input
                      value={inkExpression}
                      spellCheck={false}
                      onChange={(event) => { setInkExpression(event.target.value); setInkError(null); }}
                      aria-label="识别出的函数表达式"
                    />
                  </label>
                ) : inkReview.nodeType === 'matrixSource' && inkReview.matrix ? (
                  <span>矩阵源：[[{inkReview.matrix.a}, {inkReview.matrix.b}], [{inkReview.matrix.c}, {inkReview.matrix.d}]]</span>
                ) : (
                  <span>复杂公式将创建为公式卡（latexNote），不会自动转成函数源。</span>
                )}
                {inkReview.note ? <small>{inkReview.note}</small> : null}
                {inkError ? <p className={styles.inkReviewError} role="alert">{inkError}</p> : null}
              </div>
            </div>
            <div className={styles.inkReviewActions}>
              <button type="button" className={styles.tbtn} onClick={cancelInkReview}>取消（保留笔迹）</button>
              <button type="button" className={`${styles.tbtn} ${styles.primary}`} onClick={materializeInk}>生成积木</button>
            </div>
          </div>
        </div>
      ) : null}

      {fitReview ? (
        <div className={styles.inkReview} role="dialog" aria-modal="true" aria-label="核对曲线拟合结果">
          <div className={styles.inkReviewCard}>
            <h3>核对曲线拟合结果</h3>
            <p className={styles.fitHint}>纯本地最小二乘拟合，不识别笔迹内容；笔迹纵向中心对齐 y=0，拟合域归一到 [-4,4]。</p>
            {fitReview.entries.map((entry, index) => (
              <div key={entry.stroke.id} className={styles.inkReviewBody}>
                <InkThumbnail strokes={[entry.stroke]} />
                <div className={styles.inkReviewMeta}>
                  {entry.fit ? (
                    <>
                      <span>{curveFamilyLabel(entry.fit.family)} · RMSE {(entry.fit.rmse * 100).toFixed(1)}% · 峰值误差 {(entry.fit.maxError * 100).toFixed(1)}%</span>
                      <FitOverlay fit={entry.fit} />
                      <label>函数表达式 f(x)
                        <input
                          value={fitExpressions[index] ?? ''}
                          spellCheck={false}
                          onChange={(event) => {
                            setFitExpressions((previous) => previous.map((value, i) => (i === index ? event.target.value : value)));
                            setFitError(null);
                          }}
                          aria-label={`第 ${index + 1} 条曲线的拟合表达式`}
                        />
                      </label>
                    </>
                  ) : (
                    <span className={styles.inkReviewError}>{entry.reason}</span>
                  )}
                </div>
              </div>
            ))}
            {fitError ? <p className={styles.inkReviewError} role="alert">{fitError}</p> : null}
            <div className={styles.inkReviewActions}>
              <button type="button" className={styles.tbtn} onClick={cancelFitReview}>取消（保留笔迹）</button>
              <button type="button" className={`${styles.tbtn} ${styles.primary}`} onClick={materializeFit}>生成函数积木</button>
            </div>
          </div>
        </div>
      ) : null}

      <AiComposeModal
        open={aiComposeOpen}
        doc={doc}
        onClose={() => setAiComposeOpen(false)}
        customBlocks={customBlocks}
        loadCustomBlocks={refreshCustomBlocks}
        onApply={(nextDoc, summary, rules) => applyExperiment(nextDoc, `${summary}，支持 Ctrl+Z 撤销。`, rules)}
      />
      {keypadOpen ? (
        <Suspense fallback={null}>
          <MathLiveFloatingKeypad open={keypadOpen} onClose={() => setKeypadOpen(false)} />
        </Suspense>
      ) : null}
      <CanvasBoard workId={workId} doc={doc} setDoc={setDoc} tool={tool} inkColor={inkColor}
        fitRequest={fitRequest} onFitRequestZoom={fitExperimentZoom} highlightNodeIds={highlightIds}
        arrangeTemplate={templateParam && !workIdParam && !workId ? arrangeTemplate : undefined}
        encapsulating={encapsulating} onEndEncapsulate={() => setEncapsulating(false)}
        onAddNode={addNode} onOpenRuleCreator={setPendingAiWire} onOpenFuseCreator={setPendingAiFuse}
        onSaveCustomBlock={(record) => {
          setCustomBlocks((prev) => mergeBlueprintLibraries(prev.filter((b) => b.source === 'cloud'), listCustomBlocks()));
          syncBlockToCloud(record);
        }}
        onInkExtract={recognizeInk} onInkFit={recognizeCurves}
        onAddCustomBlock={(blockId, x, y) => {
          const block = customBlocks.find((item) => item.id === blockId);
          if (!block) return;
          setDoc((current) => ({ ...current, nodes: [...current.nodes, instantiateCustomBlock(block, x, y)] }));
          setLastPaletteItem(block.title);
        }}
        templateKind={templateParam ?? undefined} mode={activeMode} onCompose={() => setMode('compose')}
        renderTools={({ fitAll, tidyLayout, zoomBy, spawnPoint }) => <>
          {dockHidden ? (
            <button type="button" className={`${styles.dock} ${styles.dockToggle}`} onClick={() => toggleDock(false)}
              title="展开画布工具坞" aria-label="展开画布工具坞" aria-expanded="false">▴ 工具坞</button>
          ) : (
          <div className={styles.dock} role="toolbar" aria-label="画布工具坞">
            <button ref={paletteButton} type="button" aria-expanded={paletteOpen} onClick={() => setPaletteOpen((open) => !open)}>＋ 积木库</button>
            <button
              type="button"
              aria-pressed={keypadOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { setPaletteOpen(false); setKeypadOpen((open) => !open); }}
              title="打开悬浮数学公式软键盘，可向任意输入框直接输入公式与符号"
            >
              {keypadOpen ? '⌨ 收起键盘' : '⌨ 打开键盘'}
            </button>
            <button type="button" aria-pressed={tool === 'select' && !encapsulating} onClick={() => { setTool('select'); setEncapsulating(false); }} title="拖空白平移，Shift 拖动框选">平移 / 选择</button>
            <button type="button" aria-pressed={tool === 'pen'} onClick={() => { setTool(tool === 'pen' ? 'select' : 'pen'); setEncapsulating(false); }} title="手写后按 Shift 框选，可识别公式或拟合曲线">手写</button>
            {tool === 'pen' && ['#2F3A49', '#B8431F'].map((color) => <button key={color} type="button" className={styles.inkColor} style={{ background: color }} aria-label={'墨迹颜色 ' + color} aria-pressed={inkColor === color} onClick={() => setInkColor(color)} />)}
            <button type="button" aria-pressed={tool === 'erase'} onClick={() => { setTool(tool === 'erase' ? 'select' : 'erase'); setEncapsulating(false); }}>橡皮</button>
            <button type="button" disabled={!doc.strokes.length} onClick={clearInk}>清屏</button>
            <div className={styles.zoom}>
              <button type="button" aria-label="缩小" onClick={() => zoomBy(-0.15)}>−</button>
              <output>{Math.round(doc.zoom * 100)}%</output>
              <button type="button" aria-label="放大" onClick={() => zoomBy(0.15)}>＋</button>
            </div>
            <button type="button" onClick={fitAll}>适应全图</button>
            <button type="button" onClick={tidyLayout}>自动整理排版</button>
            <button type="button" onClick={() => toggleDock(true)} title="收起工具坞" aria-label="收起工具坞" aria-expanded="true">▾</button>
          </div>
          )}
          {paletteOpen && (
            <section className={styles.objectPicker} aria-label="积木库" onKeyDown={(e) => { if (e.key === 'Escape') closePalette(); }}>
            <header className={styles.objectPickerHeader}>
              <strong>积木库</strong>
              <input ref={paletteSearch} type="search" aria-label="搜索积木" placeholder="搜索名称或关键词"
                value={paletteQuery} onChange={(event) => setPaletteQuery(event.target.value)} />
              <button type="button" className={styles.tbtn} aria-label="关闭积木库" onClick={closePalette}>×</button>
            </header>
            <div className={styles.objectPickerBody}>
              <nav aria-label="积木分类" className={styles.objectCategories}>
                {paletteCategories.map((category) => <button key={category} type="button"
                  aria-pressed={!query && paletteCategory === category}
                  onClick={() => { setPaletteCategory(category); setPaletteQuery(''); }}>{category}</button>)}
              </nav>
              <div className={styles.objectResults} key={query ? 'search' : paletteCategory}>
                {!query && paletteCategory === '深度学习' && (
                  <nav className={styles.objectSubcategories} aria-label="深度学习积木用途">
                    {deepPaletteGroups.map((group) => <button key={group} type="button"
                      aria-pressed={deepPaletteGroup === group} onClick={() => setDeepPaletteGroup(group)}>{group}</button>)}
                  </nav>
                )}
                {query && <h3>搜索结果</h3>}
                {visiblePaletteGroups.length === 0 && matchingCustomBlocks.length === 0
                  && !(!query && paletteCategory === '我的积木') && <p role="status">没有匹配的积木。</p>}
                {visiblePaletteGroups.map(({ label, types }) => <section key={label}>
                  <h3>{!query && paletteCategory === '深度学习' ? label.split(' · ')[1] : label}</h3>
                  <div className={styles.objectGrid}>
                    {types.map((type) => <button key={type} type="button" className={styles.objectItem}
                      aria-label={NODE_DEFS[type].title} draggable
                      onDragStart={(e) => { e.dataTransfer.setData('application/x-wanxiang-node', type); e.dataTransfer.effectAllowed = 'copy'; }}
                      onClick={() => {
                        const point = spawnPoint();
                        addPaletteNode(createCanvasNode(type, point.x, point.y));
                        setLastPaletteItem(NODE_DEFS[type].title);
                      }}>
                      <span>{NODE_DEFS[type].title}</span>
                      <small>{NODE_DEFS[type].badge}</small>
                    </button>)}
                  </div>
                </section>)}
                {(!query && paletteCategory === '我的积木') || matchingCustomBlocks.length > 0 ? (
                  <section>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                      <h3 style={{ margin: 0 }}>{query ? '我的积木' : `我的积木库（${customBlocks.length}）`}</h3>
                      {!query ? (
                        <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                          <label className={styles.tbtn} style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}>
                            ⬆ 导入蓝图包
                            <input
                              type="file"
                              accept=".json,application/json"
                              style={{ display: 'none' }}
                              onChange={(event) => {
                                const file = event.target.files?.[0];
                                if (file) void importBlueprintsFromFile(file);
                                event.target.value = '';
                              }}
                            />
                          </label>
                          <button
                            type="button"
                            className={styles.tbtn}
                            disabled={customBlocks.length === 0}
                            onClick={() => exportBlueprintsJson(customBlocks, 'wanxiang-blueprints')}
                          >
                            ⬇ 导出全部
                          </button>
                        </div>
                      ) : null}
                    </div>
                    {matchingCustomBlocks.length === 0 ? (
                      <p role="status" className={styles.paletteEmpty}>
                        还没有保存过积木。按住 Shift 拖动框选 ≥2 块积木可「📦 封装成积木」或「✨ AI 融合」（封装后双击可钻入、点「↩ 解封」还原），也可点顶栏「＋ 创建积木」自建或导入 .json 蓝图包。
                      </p>
                    ) : (
                      <div className={styles.objectGrid}>
                        {matchingCustomBlocks.map((block) => (
                          <div key={block.id} className={styles.customBlockRow}>
                            <button type="button" className={styles.objectItem}
                              aria-label={`添加 ${block.title}`} draggable
                              onDragStart={(e) => {
                                e.dataTransfer.setData('application/x-wanxiang-custom-block', block.id);
                                e.dataTransfer.effectAllowed = 'copy';
                              }}
                              onClick={() => {
                                const point = spawnPoint();
                                addPaletteNode(instantiateCustomBlock(block, point.x, point.y));
                                setLastPaletteItem(block.title);
                              }}>
                              <span>{block.title}</span>
                              <small>{customBlockBadge(block)}</small>
                            </button>
                            <button type="button" className={styles.customBlockRemove}
                              aria-label={`导出 ${block.title}`} title="导出为 .json 蓝图分享"
                              onClick={() => exportBlueprintsJson([block], block.title)}>⬇</button>
                            <button type="button" className={styles.customBlockRemove}
                              aria-label={`删除 ${block.title}`}
                              onClick={() => void deleteCustomBlock(block)}>×</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                ) : null}
              </div>
            </div>
            <footer className={styles.objectPickerFoot} aria-live="polite">
              {lastPaletteItem ? `已添加：${lastPaletteItem}` : '点击积木，将它添加到画布'}
            </footer>
            </section>
          )}
        </>}
      />
    </div>
  );
}

export default CanvasPage;
