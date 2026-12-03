/**
 * aiRuleVerify.ts —— 「创建积木 / AI 铸造」的三关沙箱真联动校验（纯逻辑，可单测）
 *
 * 第一关：帧数与主视图内容有效，且输出严禁 NaN/Infinity；
 * 第二关：逐参数扰动，拦截改变后画面毫无变化的“假滑杆”；
 * 第三关：全量 presets 试跑，并确保至少 2 组教学情景。
 */
import { defaultAiRuleParams, type AiRuleBlockPayload } from './aiRuleBlock.ts';
import type { RuleControlSpec } from './types.ts';
import { ruleAuxiliaryOutputs } from './aiRulePorts.ts';
import { findNonFinitePath, runRuleInSandbox } from './ruleSandbox.ts';
import type { PipelineResult } from './lab408PipelineTypes.ts';

export const VIEW_LABELS: Record<AiRuleBlockPayload['preferredView'], string> = {
  auto: '自动图画',
  shapes: '2D 图形',
  grid: '网格热图',
  chart: '折线图',
  graph: '节点图',
  timeline: '时间轴',
  table: '数据表',
};

export type RuleRunInput = { text: string; params: Record<string, number>; upstream: Record<string, unknown>[]; inputs: Record<string, unknown> };
export type RuleCheckRunner = (code: string, input: RuleRunInput, options?: { strictFinite?: boolean }) => Promise<{ result: PipelineResult; elapsedMs: number }>;

export interface VerifyRuleOptions {
  /** 第三关：要求至少 2 个教学情景预设 */
  requirePresets?: boolean;
  /** 自定义多输出端口必须真实写入 data.outputs */
  checkOutputs?: boolean;
  /** 测试注入的沙箱执行器；默认使用 Web Worker 沙箱 */
  run?: RuleCheckRunner;
}

function probeForControl(control: RuleControlSpec, current: number): number | null {
  const inRange = (value: number) => (control.min === undefined || value >= control.min)
    && (control.max === undefined || value <= control.max);
  if (control.options?.length) {
    return control.options.find((option) => option.value !== current)?.value ?? null;
  }
  const candidates: number[] = [];
  if (control.min !== undefined) candidates.push(control.min);
  if (control.max !== undefined) candidates.push(control.max);
  const span = control.min !== undefined && control.max !== undefined ? (control.max - control.min) / 10 : 0;
  const step = control.step && control.step > 0 ? control.step : (span || 0.1);
  candidates.push(current + step, current - step);
  return candidates.find((value) => Number.isFinite(value) && value !== current && inRange(value)) ?? null;
}

export function assertFrameQuality(payload: AiRuleBlockPayload, result: PipelineResult): void {
  const frames = result.frames;
  if (!frames.length) throw new Error('规则至少需要返回 1 帧数据');
  const first = frames[0]!;
  const identical = frames.length >= 2
    && frames.every((frame) => frame.title === first.title && (frame.summary ?? '') === (first.summary ?? ''));
  if (identical) throw new Error('所有帧的标题与摘要完全相同，动画没有真实演化；请让每帧展示不同阶段与实时数值');
  const view = payload.preferredView;
  const animated = view === 'shapes' || view === 'grid' || view === 'graph' || view === 'timeline';
  if (animated && frames.length < 8) {
    throw new Error(`「${VIEW_LABELS[view]}」动画至少需要 8 帧来展示演化过程（当前只有 ${frames.length} 帧）`);
  }
  if (view === 'shapes' && !frames.some((frame) => (frame.shapes?.items.length ?? 0) > 0)) {
    throw new Error('shapes 主视图没有任何图元，请绘制主体、矢量与标注');
  }
  if (view === 'grid' && !frames.some((frame) => (frame.grid?.cells.length ?? 0) > 0)) {
    throw new Error('grid 主视图没有有效网格数据');
  }
  if (view === 'graph' && !frames.some((frame) => (frame.graph?.nodes.length ?? 0) > 0)) {
    throw new Error('graph 主视图没有节点数据');
  }
  if (view === 'timeline' && !frames.some((frame) => (frame.timeline?.length ?? 0) > 0)) {
    throw new Error('timeline 主视图没有时间轴轨道');
  }
  if (view === 'table' && !frames.some((frame) => (frame.rows?.length ?? 0) > 0)) {
    throw new Error('table 主视图没有数据行');
  }
  if (view === 'chart') {
    const lines = frames.flatMap((frame) => frame.series ?? []);
    if (!lines.some((line) => line.values.length >= 2)) throw new Error('chart 主视图没有有效曲线（至少需要 2 个数据点）');
    if (lines.every((line) => line.values.every((value) => value === 0))) throw new Error('chart 曲线全为零常数，无法展示变化');
  }
}

function verifyOutputs(payload: AiRuleBlockPayload, result: PipelineResult): void {
  const declared = result.data.outputs;
  const values = ruleAuxiliaryOutputs(result, payload.title, payload.outputs, payload.controls, undefined, payload.namedOut);
  for (const port of payload.outputs ?? []) {
    if (!declared || typeof declared !== 'object' || !Object.hasOwn(declared, port.id)
      || ((port.id !== 'out' || payload.namedOut) && values[port.id]?.kind !== port.kind)) {
      throw new Error(`data.outputs 缺少有效的「${port.id}」(${port.kind})`);
    }
    const value = (declared as Record<string, unknown>)[port.id];
    if (port.kind === 'scalar' && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`「${port.id}」必须是有限数值`);
    }
    if (port.kind === 'series' && (!Array.isArray(value) || !value.length
      || !value.every((item) => typeof item === 'number' && Number.isFinite(item)))) {
      throw new Error(`「${port.id}」必须是非空有限数值数组`);
    }
  }
}

export async function verifyAiRulePayload(
  payload: AiRuleBlockPayload,
  params?: Record<string, number>,
  text?: string,
  upstream: Record<string, unknown>[] = [],
  inputs: Record<string, unknown> = {},
  checkOutputsOrOptions: boolean | VerifyRuleOptions = false,
): Promise<string> {
  const options: VerifyRuleOptions = typeof checkOutputsOrOptions === 'boolean'
    ? { checkOutputs: checkOutputsOrOptions } : checkOutputsOrOptions;
  const checkOutputs = options.checkOutputs ?? false;
  const run: RuleCheckRunner = options.run ?? runRuleInSandbox;
  const effectiveText = text ?? payload.defaultText ?? '';
  const base = { ...defaultAiRuleParams(payload), ...(params ?? {}) };
  const signatureOf = (result: PipelineResult): string => JSON.stringify([result.data, result.frames]);

  const execute = async (runText: string, samples: Record<string, number>): Promise<PipelineResult> => {
    const { result } = await run(payload.code, { text: runText, params: samples, upstream, inputs }, { strictFinite: true });
    const badPath = findNonFinitePath(result);
    if (badPath) throw new Error(`输出包含非有限数值（NaN/Infinity）：${badPath}`);
    assertFrameQuality(payload, result);
    return result;
  };

  try {
    if (options.requirePresets && (payload.presets?.length ?? 0) < 2) {
      throw new Error('需要至少 2 个教学情景预设，请补充「预设」后再试');
    }
    const baseline = await execute(effectiveText, base);
    const baselineSignature = signatureOf(baseline);
    for (const preset of payload.presets ?? []) {
      const result = await execute(preset.text ?? effectiveText, { ...base, ...preset.params });
      if (checkOutputs) verifyOutputs(payload, result);
    }
    if (checkOutputs) verifyOutputs(payload, baseline);
    // 第二关：逐个扰动 controls，拦截“假滑杆”。
    for (const control of payload.controls.slice(0, 6)) {
      const current = Number.isFinite(base[control.key]) ? base[control.key]! : control.value;
      const probe = probeForControl(control, current);
      if (probe === null) continue;
      const result = await execute(effectiveText, { ...base, [control.key]: probe });
      if (signatureOf(result) === baselineSignature) {
        throw new Error(`参数「${control.label}」改变后输出无任何变化，请在计算逻辑中真实使用 params.${control.key}`);
      }
    }
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : '规则试跑失败';
  }
}
