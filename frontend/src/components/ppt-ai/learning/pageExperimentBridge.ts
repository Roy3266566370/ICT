/**
 * pageExperimentBridge.ts —— 本页学习 AI 助教与当前页实验（定象坊插件 + AI 实验 + 活页剧场）的实时双向操控总线。
 *
 * 设计要点：
 * - 模块级轻量控制器注册表，组件挂载时注册、卸载时自动注销，无内存泄漏；
 * - 支持读取当前页所有可操控实验的实时参数（含范围/当前值）、预设列表、时间轴与播放状态；
 * - 支持全量动作协议（set_params / adjust_params / apply_preset / set_time / play / pause / compare / focus / reset）；
 * - 执行后返回结构化的 before → after diff、被拒动作原因（含可用参数列表）以及一键撤回（undo）。
 */

export interface PageExperimentParam {
  key: string;
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}

export interface PageExperimentPreset {
  id: string;
  label: string;
}

export interface PageExperimentState {
  node_id: string;
  kind: 'workshop_plugin' | 'demo';
  title: string;
  template_kind?: string;
  params: PageExperimentParam[];
  presets: PageExperimentPreset[];
  has_timeline?: boolean;
  timeline_t?: number;
  playing?: boolean;
  focus_targets?: string[];
}

export type PageExperimentActionType =
  | 'set_params'
  | 'adjust_params'
  | 'apply_preset'
  | 'set_time'
  | 'play'
  | 'pause'
  | 'compare'
  | 'focus'
  | 'reset';

export interface CompareVariantSpec {
  label: string;
  params: Record<string, number>;
}

export interface PageExperimentAction {
  node_id: string;
  type: PageExperimentActionType;
  params?: Record<string, number>;
  deltas?: Record<string, number>;
  scales?: Record<string, number>;
  preset_id?: string;
  t?: number;
  compare_variants?: CompareVariantSpec[];
  focus_target?: string;
  before?: Record<string, number>;
  after?: Record<string, number>;
  summary?: string;
}

export interface ActionParamDiff {
  key: string;
  label: string;
  before: number;
  after: number;
  unit?: string;
}

export interface AppliedExperimentAction {
  node_id: string;
  title: string;
  type: PageExperimentActionType;
  description: string;
  diffs?: ActionParamDiff[];
  compareVariants?: CompareVariantSpec[];
  activeVariantIndex?: number;
  focusTarget?: string;
}

export interface RejectedExperimentAction {
  node_id: string;
  type: string;
  reason: string;
  available?: string[];
}

export type ControllerApplyResult =
  | AppliedExperimentAction
  | { applied?: AppliedExperimentAction | null; rejected?: RejectedExperimentAction[] }
  | null;

export interface ExperimentActionBatchResult {
  applied: AppliedExperimentAction[];
  rejected: RejectedExperimentAction[];
  undo: () => void;
}

export interface PageExperimentController {
  nodeId: string;
  getState: () => PageExperimentState | null;
  takeSnapshot: () => unknown;
  restoreSnapshot: (snapshot: unknown) => void;
  applyAction: (action: PageExperimentAction) => ControllerApplyResult;
  pulseHighlight?: (focusTarget?: string) => void;
}

const controllers = new Map<string, PageExperimentController>();
const listeners = new Set<() => void>();
let lastActionSummary = '';

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* 忽略单个监听回调异常，确保总线稳定 */
    }
  }
}

export function notifyPageExperimentsChanged(): void {
  notify();
}

export function recordExperimentUserAction(summary: string): void {
  const trimmed = summary.trim();
  if (trimmed) {
    lastActionSummary = trimmed.slice(0, 180);
  }
}

export function getLastExperimentActionSummary(): string | undefined {
  return lastActionSummary || undefined;
}

export function registerPageExperiment(controller: PageExperimentController): () => void {
  controllers.set(controller.nodeId, controller);
  notify();
  return () => {
    if (controllers.get(controller.nodeId) === controller) {
      controllers.delete(controller.nodeId);
      notify();
    }
  };
}

export function subscribePageExperiments(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function listPageExperiments(): PageExperimentState[] {
  const states: PageExperimentState[] = [];
  for (const controller of controllers.values()) {
    const state = controller.getState();
    if (state) states.push(state);
  }
  return states;
}

function isStructuredApplyResult(
  value: ControllerApplyResult,
): value is { applied?: AppliedExperimentAction | null; rejected?: RejectedExperimentAction[] } {
  return Boolean(value && typeof value === 'object' && ('applied' in value || 'rejected' in value));
}

export function executePageExperimentActions(
  actions: readonly PageExperimentAction[],
): ExperimentActionBatchResult {
  const snapshots = new Map<string, { controller: PageExperimentController; snapshot: unknown }>();
  const applied: AppliedExperimentAction[] = [];
  const rejected: RejectedExperimentAction[] = [];
  const availableNodes = listPageExperiments().map((exp) => `${exp.title || exp.node_id} (${exp.node_id})`);

  for (const action of actions) {
    const controller = controllers.get(action.node_id);
    if (!controller) {
      rejected.push({
        node_id: action.node_id,
        type: action.type,
        reason: `未找到可操控的实验「${action.node_id}」`,
        available: availableNodes,
      });
      continue;
    }
    if (!snapshots.has(action.node_id)) {
      snapshots.set(action.node_id, { controller, snapshot: controller.takeSnapshot() });
    }
    const rawResult = controller.applyAction(action);
    if (!rawResult) {
      rejected.push({
        node_id: action.node_id,
        type: action.type,
        reason: `实验「${controller.getState()?.title || action.node_id}」暂不支持此操作（${action.type}）`,
      });
      continue;
    }
    if (isStructuredApplyResult(rawResult)) {
      if (rawResult.applied) {
        applied.push(rawResult.applied);
        controller.pulseHighlight?.(rawResult.applied.focusTarget);
      }
      if (rawResult.rejected?.length) {
        rejected.push(...rawResult.rejected);
      }
    } else {
      applied.push(rawResult);
      controller.pulseHighlight?.(rawResult.focusTarget);
    }
  }

  if (applied.length > 0) {
    recordExperimentUserAction(applied.map((item) => `${item.title}: ${item.description}`).join('；'));
    notify();
  }

  return {
    applied,
    rejected,
    undo: () => {
      for (const { controller, snapshot } of snapshots.values()) {
        controller.restoreSnapshot(snapshot);
        controller.pulseHighlight?.();
      }
      recordExperimentUserAction('撤销了上一次实验调节');
      notify();
    },
  };
}

export function resetAllPageExperiments(): ExperimentActionBatchResult {
  const actions: PageExperimentAction[] = listPageExperiments().map((exp) => ({
    node_id: exp.node_id,
    type: 'reset',
  }));
  return executePageExperimentActions(actions);
}

/** 格式化参数数值，避免浮点尾数噪音（如 0.30000000000000004）。 */
export function formatParamValue(value: number, unit?: string): string {
  const rounded = Number(value.toFixed(4));
  return `${rounded}${unit || ''}`;
}
