/**
 * pageExperimentBridge.ts —— 本页学习 AI 助教与当前页实验（定象坊插件 + AI 实验）的实时双向操控总线。
 *
 * 设计要点：
 * - 模块级轻量控制器注册表，组件挂载时注册、卸载时自动注销，无内存泄漏；
 * - 支持读取当前页所有可操控实验的实时参数（含范围/当前值）与预设列表；
 * - 支持执行结构化操控动作，并在执行前记录快照，返回一键可撤回（undo）记录。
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
}

export interface PageExperimentAction {
  node_id: string;
  type: 'set_params' | 'apply_preset' | 'set_time' | 'reset';
  params?: Record<string, number>;
  preset_id?: string;
  t?: number;
  summary?: string;
}

export interface AppliedExperimentAction {
  node_id: string;
  title: string;
  type: PageExperimentAction['type'];
  description: string;
}

export interface ExperimentActionBatchResult {
  applied: AppliedExperimentAction[];
  undo: () => void;
}

export interface PageExperimentController {
  nodeId: string;
  getState: () => PageExperimentState | null;
  takeSnapshot: () => unknown;
  restoreSnapshot: (snapshot: unknown) => void;
  applyAction: (action: PageExperimentAction) => AppliedExperimentAction | null;
}

const controllers = new Map<string, PageExperimentController>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore listener errors */
    }
  }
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

export function executePageExperimentActions(
  actions: readonly PageExperimentAction[],
): ExperimentActionBatchResult {
  const snapshots = new Map<string, { controller: PageExperimentController; snapshot: unknown }>();
  const applied: AppliedExperimentAction[] = [];

  for (const action of actions) {
    const controller = controllers.get(action.node_id);
    if (!controller) continue;
    if (!snapshots.has(action.node_id)) {
      snapshots.set(action.node_id, { controller, snapshot: controller.takeSnapshot() });
    }
    const result = controller.applyAction(action);
    if (result) applied.push(result);
  }

  if (applied.length > 0) notify();

  return {
    applied,
    undo: () => {
      for (const { controller, snapshot } of snapshots.values()) {
        controller.restoreSnapshot(snapshot);
      }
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
