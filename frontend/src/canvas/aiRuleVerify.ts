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
import type { PipelineFrame, PipelineResult } from './lab408PipelineTypes.ts';

export const VIEW_LABELS: Record<AiRuleBlockPayload['preferredView'], string> = {
  auto: '自动图画',
  shapes: '2D 图形',
  grid: '网格热图',
  chart: '折线图',
  graph: '节点图',
  timeline: '时间轴',
  table: '数据表',
  panels: '对照面板',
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

export function probeForControl(control: RuleControlSpec, current: number): number | null {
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

const ERROR_LINE_RE = /(?:第\s*(\d+)\s*行|line\s*(\d+)|:(\d+):\d+)/i;

/** 把沙箱/契约原始报错翻译成人话，并尽量指出出错行号。 */
export function humanizeRuleError(raw: string): string {
  const text = (raw || '').trim();
  if (!text) return '规则试跑失败，请检查代码后重试';
  const lineMatch = text.match(ERROR_LINE_RE);
  const line = lineMatch ? Number(lineMatch[1] || lineMatch[2] || lineMatch[3]) : null;
  const prefix = line && Number.isFinite(line) ? `第 ${line} 行：` : '';
  if (/ReferenceError|is not defined|未定义|not defined/i.test(text)) {
    const name = text.match(/(?:ReferenceError:\s*)?([A-Za-z_$][\w$]*)\s+is not defined/)?.[1]
      ?? text.match(/(?:变量|params\.)([A-Za-z_$][\w$]*)[^\n]*未定义/)?.[1];
    return `${prefix}变量 ${name ?? '（未命名）'} 未定义，无法继续计算`;
  }
  if (/TypeError|not a function|Cannot read propert|undefined is not|null is not/i.test(text)) {
    return `${prefix}类型不匹配：读取空值或调用了非函数，请检查数组越界或 undefined`;
  }
  if (/非有限数值/.test(text)) {
    return `${prefix}计算出现非有限数值（NaN/Infinity），请检查除零、对数/开方定义域或未定义变量`;
  }
  if (/超时|timeout/i.test(text)) {
    return `${prefix}计算超过 300ms 沙箱预算，请减少循环次数或降低采样密度`;
  }
  if (/data\.outputs|输出端口|必须是非空有限数值数组|必须是有限数值/.test(text)) {
    return `${prefix}输出端口没有写入有效数据：请把结果写入 data.outputs.端口名`;
  }
  if (/至少需要 8 帧|完全相同|没有有效曲线|全为零常数|主视图|教学情景预设/.test(text)) {
    return `${prefix}${text}`;
  }
  return `${prefix}${text.length > 160 ? `${text.slice(0, 160)}…` : text}`;
}

export function drawablePanelCount(frame: PipelineFrame): number {
  return frame.panels?.filter((panel) =>
    panel.grid?.cells.some((row) => row.length > 0) || panel.series?.some((line) => line.values.length >= 2)).length ?? 0;
}

/** 一帧是否能立即画出曲线、热图、图形、节点或表格；只有标题/摘要/单点不算可绘制。 */
export function frameDrawable(frame: PipelineFrame): boolean {
  if (frame.panels?.length) return drawablePanelCount(frame) > 0;
  if (frame.grid?.cells.some((row) => row.length > 0)) return true;
  if (frame.series?.some((line) => line.values.length >= 2)) return true;
  if (frame.shapes?.items.length) return true;
  if (frame.graph?.nodes.length) return true;
  if (frame.timeline?.length) return true;
  return Boolean(frame.rows?.some((row) => row.length));
}

/** 舞台默认游标：跳到第一张有内容可画的帧，避免一进入就停在空白首帧。 */
export function firstDrawableFrameIndex(frames: readonly PipelineFrame[]): number {
  const index = frames.findIndex(frameDrawable);
  return index < 0 ? 0 : index;
}

export function assertFrameQuality(payload: AiRuleBlockPayload, result: PipelineResult): void {
  const frames = result.frames;
  if (!frames.length) throw new Error('规则至少需要返回 1 帧数据');
  const first = frames[0]!;
  const view = payload.preferredView;
  const identical = frames.length >= 2
    && frames.every((frame) => frame.title === first.title && (frame.summary ?? '') === (first.summary ?? ''));
  if (identical && view !== 'panels') throw new Error('所有帧的标题与摘要完全相同，动画没有真实演化；请让每帧展示不同阶段与实时数值');
  if (view === 'panels' && !frames.some((frame) => drawablePanelCount(frame) >= 2)) {
    throw new Error('panels 主视图至少需要一帧包含两个有效对照面板');
  }
  if (view === 'chart' && !(first.series?.some((line) => line.values.length >= 2))) {
    throw new Error('chart 首帧没有可绘制曲线：首帧不能只有标题、摘要或单个数据点，请直接输出至少 2 个点的曲线');
  }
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

export function ruleOutputSignature(payload: AiRuleBlockPayload, result: PipelineResult): string {
  if (payload.preferredView !== 'panels') return JSON.stringify([result.data, result.frames]);
  return JSON.stringify(result.frames.map((frame) => frame.panels?.map((panel) =>
    panel.grid?.cells ?? panel.series?.map((line) => line.values))));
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
  const signatureOf = (result: PipelineResult): string => ruleOutputSignature(payload, result);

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
