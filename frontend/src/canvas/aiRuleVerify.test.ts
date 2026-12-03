import assert from 'node:assert/strict';
import test from 'node:test';

import { humanizeRuleError, verifyAiRulePayload, type RuleCheckRunner } from './aiRuleVerify.ts';
import type { AiRuleBlockPayload } from './aiRuleBlock.ts';
import type { PipelineFrame, PipelineResult } from './lab408PipelineTypes.ts';

const CODE = 'function run() { return { data: {}, frames: [] }; }';

function makePayload(overrides: Partial<AiRuleBlockPayload> = {}): AiRuleBlockPayload {
  return {
    version: 1, prompt: '测试', title: '测试积木', summary: '', controls: [],
    preferredView: 'chart', code: CODE, ...overrides,
  };
}

function seriesFrame(title: string, values: number[]): PipelineFrame {
  return { title, summary: title, series: [{ label: 'y', values }] };
}

function runnerOf(build: (input: { text: string; params: Record<string, number> }) => PipelineResult): RuleCheckRunner {
  return async (_code, input) => ({ result: build(input), elapsedMs: 1 });
}

test('第一关：递归拦截 NaN/Infinity 并定位路径', async () => {
  const payload = makePayload();
  const run = runnerOf(() => ({ data: { value: 1 }, frames: [seriesFrame('响应', [1, Number.NaN])] }));
  const failure = await verifyAiRulePayload(payload, undefined, '', [], {}, { run });
  assert.match(failure, /非有限数值/);
  assert.match(failure, /frames\[0\]\.series\[0\]\.values\[1\]/);
  const infinite = runnerOf(() => ({ data: { value: Number.POSITIVE_INFINITY }, frames: [seriesFrame('响应', [1, 2])] }));
  assert.match(await verifyAiRulePayload(payload, undefined, '', [], {}, { run: infinite }), /非有限数值.*value/);
});

test('第一关：shapes 动画少于 8 帧被拒绝，chart 1 帧实时响应放行', async () => {
  const shapes = makePayload({ preferredView: 'shapes' });
  const shortAnimation = runnerOf(() => ({
    data: {},
    frames: Array.from({ length: 2 }, (_, index) => ({
      title: `第 ${index} 帧`, summary: `位移 ${index}`,
      shapes: { items: [{ kind: 'circle', cx: 20, cy: 20, r: 4 }] },
    })),
  }));
  assert.match(await verifyAiRulePayload(shapes, undefined, '', [], {}, { run: shortAnimation }), /至少需要 8 帧/);
  const chart = makePayload({ preferredView: 'chart' });
  const realtime = runnerOf(() => ({ data: {}, frames: [seriesFrame('正态密度', [0.1, 0.2, 0.1])] }));
  assert.equal(await verifyAiRulePayload(chart, undefined, '', [], {}, { run: realtime }), '');
});

test('第一关：所有帧标题摘要相同或图表全零被拒绝', async () => {
  const payload = makePayload();
  const identical = runnerOf(() => ({
    data: {},
    frames: [seriesFrame('相同', [1, 2]), seriesFrame('相同', [2, 3])],
  }));
  assert.match(await verifyAiRulePayload(payload, undefined, '', [], {}, { run: identical }), /完全相同/);
  const zero = runnerOf(() => ({ data: {}, frames: [seriesFrame('零', [0, 0, 0])] }));
  assert.match(await verifyAiRulePayload(payload, undefined, '', [], {}, { run: zero }), /全为零常数/);
});

test('第二关：改变参数后输出不变的假滑杆被拦截', async () => {
  const payload = makePayload({
    controls: [{ key: 'rate', label: '扩散率', value: 0.5, min: 0, max: 1, step: 0.1 }],
  });
  const fake = runnerOf(() => ({ data: {}, frames: [seriesFrame('固定', [1, 2, 3])] }));
  const failure = await verifyAiRulePayload(payload, undefined, '', [], {}, { run: fake });
  assert.match(failure, /参数「扩散率」改变后输出无任何变化/);
  assert.match(failure, /params\.rate/);
});

test('第二关：真实消费 params 的滑杆通过', async () => {
  const payload = makePayload({
    controls: [{ key: 'rate', label: '扩散率', value: 0.5, min: 0, max: 1, step: 0.1 }],
  });
  const real = runnerOf(({ params }) => {
    const rate = params.rate ?? 0.5;
    return { data: { value: rate }, frames: [seriesFrame(`速率 ${rate}`, [rate, rate + 1])] };
  });
  assert.equal(await verifyAiRulePayload(payload, undefined, '', [], {}, { run: real }), '');
});

test('第三关：presets 少于 2 组或任一预设输出 NaN 被拦截', async () => {
  const payload = makePayload({
    presets: [{ label: '仅一组', params: {} }],
  });
  const ok = runnerOf(() => ({ data: {}, frames: [seriesFrame('响应', [1, 2])] }));
  assert.match(await verifyAiRulePayload(payload, undefined, '', [], {}, { run: ok, requirePresets: true }), /至少 2 个教学情景预设/);
  const withPresets = makePayload({
    presets: [{ label: '低', params: { rate: 0.1 } }, { label: '高', params: { rate: 0.9 } }],
    controls: [{ key: 'rate', label: '速率', value: 0.5, min: 0, max: 1, step: 0.1 }],
  });
  const badPreset = runnerOf(({ params }) => ({
    data: {},
    frames: [seriesFrame('响应', params.rate === 0.9 ? [Number.NaN, 1] : [params.rate ?? 0.5, 1])],
  }));
  assert.match(await verifyAiRulePayload(withPresets, undefined, '', [], {}, { run: badPreset, requirePresets: true }), /非有限数值/);
});

test('humanizeRuleError 翻译常见报错并提取行号', () => {
  assert.match(humanizeRuleError('ReferenceError: params is not defined（第 12 行）'), /第 12 行：变量 params 未定义/);
  assert.match(humanizeRuleError('TypeError: Cannot read properties of undefined'), /类型不匹配/);
  assert.match(humanizeRuleError('计算超时（可能存在死循环）'), /300ms/);
  assert.match(humanizeRuleError('data.outputs 缺少有效的「price」'), /输出端口/);
  assert.match(humanizeRuleError('输出包含非有限数值（NaN/Infinity）：frames[2].series'), /非有限数值/);
});
