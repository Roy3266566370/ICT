import { inferCockpitWeight, type CockpitWeight } from './cockpitLayout.ts';
import type { NodeBodyProps, NodeDef } from './nodes.tsx';
import type { CanvasNode, Wire } from './types.ts';
import type { WorkshopEmbedOptions } from './pluginPresets.ts';

export type InstrumentLayoutMode = 'hero-with-minis' | 'peer-with-minis' | 'tabs-only';

export type InstrumentViewMode = 'overview' | 'focus' | 'compare';

/** 全局仿真时钟控制（原 CockpitStage 定义，融合后由 InstrumentStage 消费） */
export interface SimClockControl {
  tick: number;
  playing: boolean;
  hasDelayRegister: boolean;
  onTogglePlay: () => void;
  onStep: () => void;
  onReset: () => void;
}

export interface InstrumentViewItem {
  id: string;
  type: CanvasNode['type'];
  badge: NodeDef['badge'];
  weight: CockpitWeight;
}

interface InstrumentStagePlan {
  mode: InstrumentLayoutMode;
  primaryId: string;
  miniIds: string[];
  showTabs: boolean;
  allowCompare: boolean;
}

export function instrumentViewItem(
  node: CanvasNode,
  props: Parameters<typeof inferCockpitWeight>[1],
  def: Pick<NodeDef, 'badge' | 'cockpitWeight'>,
): InstrumentViewItem {
  return { id: node.id, type: node.type, badge: def.badge, weight: inferCockpitWeight(node, props, def) };
}

export function isInstrumentObserver(item: Pick<InstrumentViewItem, 'badge' | 'type'>) {
  return item.badge === '视图' || item.type === 'spark';
}

// 核心仿真/视图积木：未显式钉选时优先作为交互仪器态主焦点
const coreStageTypes: ReadonlySet<CanvasNode['type']> = new Set<CanvasNode['type']>([
  'universalStageView', 'springOsc', 'projectile', 'pendulum', 'trailView', 'energyMeter',
  'fieldView', 'squareView', 'transformView', 'functionPlot', 'boundaryView', 'emFieldView',
  'studyTrajectory', 'gradientContour', 'odeSlopeField', 'matrixHeatmapView',
]);

// 纯源/纯输入控件：自身无舞台，不应抢占主焦点（全部是纯源时才兜底）
const pureInputTypes: ReadonlySet<string> = new Set([
  'slider', 'ticker', 'clock', 'number', 'delayRegister', 'matrixSource',
  'functionSource', 'func2dSource', 'vectorFieldSource',
]);

// 便签类：永远不作为仪器视图卡片
const noteTypes: ReadonlySet<string> = new Set(['textNote', 'latexNote']);

// 总览态需要过滤的控制源（保留 matrixSource 等仍可作对照视图的类型，与方案列表一致）
const overviewNoiseTypes: ReadonlySet<string> = new Set([
  'slider', 'ticker', 'clock', 'delayRegister', 'number', 'textNote', 'latexNote',
]);

export function isDisplayViewNode(
  node: Pick<CanvasNode, 'type'>,
  badgeOf: (type: CanvasNode['type']) => string | undefined,
): boolean {
  if (noteTypes.has(node.type) || overviewNoiseTypes.has(node.type)) return false;
  if (coreStageTypes.has(node.type)) return true;
  if (node.type === 'aiRuleBlock' || node.type === 'universalStageView' || node.type === 'composite') return true;
  const badge = badgeOf(node.type);
  return badge === '视图' || badge === '实验';
}

// 未手工钉选时，主舞台视图集合自动筛选展示类积木；无任何展示类积木才回退到全部非便签节点
export function filterDisplayViews<T extends Pick<CanvasNode, 'id' | 'type'>>(
  nodes: readonly T[],
  badgeOf: (type: CanvasNode['type']) => string | undefined,
): T[] {
  const candidates = nodes.filter((node) => !noteTypes.has(node.type));
  const displays = candidates.filter((node) => isDisplayViewNode(node, badgeOf));
  return displays.length > 0 ? displays : candidates;
}

export function defaultInstrumentViewMode({ slideInstrument, displayMode, viewCount, preference }: {
  slideInstrument?: boolean;
  displayMode?: WorkshopEmbedOptions['display_mode'];
  viewCount: number;
  preference?: InstrumentViewMode;
}): InstrumentViewMode {
  const guarded = Boolean(slideInstrument) || displayMode === 'compact' || displayMode === 'stage_only';
  if (guarded || viewCount < 2) return 'focus';
  return preference && preference !== 'compare' ? preference : 'overview';
}

export type InstrumentViewAction =
  | { type: 'zoom' }
  | { type: 'return-overview' }
  | { type: 'escape' }
  | { type: 'select-mode'; mode: InstrumentViewMode };

// 总览 ↔ 放大 ↔ 对照 的视图模式迁移（组件与单测共用）
export function nextInstrumentViewMode(
  current: InstrumentViewMode,
  action: InstrumentViewAction,
  canOverview: boolean,
): InstrumentViewMode {
  switch (action.type) {
    case 'zoom': return canOverview ? 'focus' : current;
    case 'return-overview': return canOverview ? 'overview' : 'focus';
    case 'escape': return canOverview && current !== 'overview' ? 'overview' : current;
    case 'select-mode':
      if (action.mode !== 'overview' || canOverview) return action.mode;
      return current;
  }
}

export function pickDefaultInstrumentView(views: readonly InstrumentViewItem[]): string {
  if (!views.length) return '';
  const rank = (item: InstrumentViewItem): number => {
    if (item.weight === 'hero') return 0;
    if (item.type === 'aiRuleBlock' || item.type === 'composite') return 1;
    if (coreStageTypes.has(item.type)) return 2;
    if (isInstrumentObserver(item)) return 3;
    if (pureInputTypes.has(item.type)) return 5;
    return 4;
  };
  let best = views[0]!;
  for (const item of views) if (rank(item) < rank(best)) best = item;
  return best.id;
}

export function visibleInstrumentOutputs(
  nodeId: string, wires: readonly Wire[], observerIds: Iterable<string>,
): NonNullable<NodeBodyProps['wiredOutputs']> {
  const observers = new Set(observerIds);
  return new Set(wires.filter(wire => wire.from === nodeId && observers.has(wire.to))
    .map(wire => wire.fromPort ?? 'out'));
}

export function planInstrumentStage(
  views: readonly InstrumentViewItem[],
  { activeId, hasProcess, slideInstrument, displayMode }: {
    activeId?: string;
    hasProcess?: boolean;
    slideInstrument?: boolean;
    displayMode?: WorkshopEmbedOptions['display_mode'];
  } = {},
): InstrumentStagePlan {
  const guarded = slideInstrument || displayMode === 'compact' || displayMode === 'stage_only';
  const primaryId = views.find(view => view.id === activeId)?.id ?? pickDefaultInstrumentView(views);
  const tabs: InstrumentStagePlan = {
    mode: 'tabs-only', primaryId, miniIds: [], showTabs: views.length > 1,
    allowCompare: !guarded && views.length > 1,
  };
  if (hasProcess || guarded || views.length <= 1 || views.length > 4
    || views.some(view => view.type === 'aiRuleBlock' || view.type === 'composite')) return tabs;

  const heroes = views.filter(view => view.weight === 'hero');
  if (heroes.length === 1) {
    const hero = heroes[0]!.id;
    return { mode: 'hero-with-minis', primaryId: hero, miniIds: views.filter(view => view.id !== hero).map(view => view.id),
      showTabs: false, allowCompare: false };
  }
  if (views.every(isInstrumentObserver)) {
    return { ...tabs, mode: 'peer-with-minis', miniIds: views.filter(view => view.id !== primaryId).map(view => view.id) };
  }
  return tabs;
}
