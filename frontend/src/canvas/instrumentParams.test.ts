import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverInstrumentParams, isRuleControlDrivenByUpstreamSlider } from './instrumentParams.ts';
import type { CanvasDoc, CanvasNode } from './types.ts';

const node = (id: string, type: CanvasNode['type'], params: Record<string, number> = {}, extra: Partial<CanvasNode> = {}) =>
  ({ id, type, x: 0, y: 0, params, ...extra }) as CanvasNode;
const titleOf = (n: CanvasNode) => n.text ?? n.id;

const doc = (nodes: CanvasNode[]): CanvasDoc =>
  ({ version: 1, title: 't', nodes, wires: [], strokes: [], zoom: 1 });

test('未配置 exposed_params 时自动收集顶层滑杆（真实 min/max/step）与延迟寄存器初值', () => {
  const canvas = doc([
    node('zeta', 'slider', { v: 0.2, min: 0, max: 1, step: 0.01 }, { text: '阻尼比' }),
    node('mass', 'slider', { v: 2, min: 0.5, max: 10, step: 0.5 }, { text: '质量' }),
    node('reg', 'delayRegister', { init: 3 }, { text: '寄存器A' }),
    node('view', 'universalStageView'),
  ]);
  const items = discoverInstrumentParams({ doc: canvas, exposed: [], nodeTitle: titleOf });
  assert.deepEqual(items.map((item) => item.key), ['zeta:v', 'mass:v', 'reg:init']);
  const zeta = items[0]!;
  assert.equal(zeta.label, '阻尼比');
  assert.equal(zeta.value, 0.2);
  assert.equal(zeta.min, 0);
  assert.equal(zeta.max, 1);
  assert.equal(zeta.step, 0.01);
  if (zeta.kind !== 'node') assert.fail('滑杆应为节点级参数');
  assert.equal(zeta.nodeId, 'zeta');
  assert.equal(zeta.paramKey, 'v');
  const reg = items[2]!;
  if (reg.kind !== 'node') assert.fail('寄存器应为节点级参数');
  assert.equal(reg.paramKey, 'init');
  assert.equal(reg.value, 3);
});

test('已被 exposed_params 钉选的滑杆不重复收集', () => {
  const canvas = doc([node('zeta', 'slider', { v: 0.2, min: 0, max: 1, step: 0.01 }, { text: '阻尼比' })]);
  const items = discoverInstrumentParams({
    doc: canvas,
    exposed: [{ node_id: 'zeta', param_key: 'v', min: 0, max: 1, step: 0.01 }],
    nodeTitle: titleOf,
  });
  assert.deepEqual(items, []);
});

test('自动收集顶层复合积木的外露子参数并可定位写回目标', () => {
  const sub = {
    nodes: [node('inner', 'slider', { v: 5, min: 0, max: 20, step: 1 })],
    wires: [],
    boundary: { inputs: [], outputs: [] },
    exposedParams: [{ nodeId: 'inner', paramKey: 'v', label: '速度', min: 0, max: 20, step: 1 }],
  } as unknown as NonNullable<CanvasNode['sub']>;
  const canvas = doc([node('comp', 'composite', {}, { text: '小车模块', sub })]);
  const [item] = discoverInstrumentParams({ doc: canvas, exposed: [], nodeTitle: titleOf });
  assert.ok(item && item.kind === 'composite');
  assert.equal(item.key, 'comp:inner:v');
  assert.equal(item.label, '速度');
  assert.equal(item.value, 5);
  assert.equal(item.compId, 'comp');
  assert.equal(item.innerId, 'inner');
  assert.equal(item.paramKey, 'v');
});

test('AI 规则块内部滑杆已由上游顶层 slider 驱动时自动去重识别（按端口名或归一化标题）', () => {
  const sArpu = node('s1', 'slider', { v: 50, min: 10, max: 200, step: 1 }, { text: '客单价 ARPU ($/月)' });
  const sDamp = node('s2', 'slider', { v: 0.1, min: 0, max: 1, step: 0.01 }, { text: '阻尼系数' });
  const rule = node('r1', 'aiRuleBlock');
  const canvas: CanvasDoc = {
    version: 1,
    title: 't',
    nodes: [sArpu, sDamp, rule],
    wires: [
      { id: 'w1', from: 's1', fromPort: 'out', to: 'r1', toPort: 'in' },
      { id: 'w2', from: 's2', fromPort: 'out', to: 'r1', toPort: 'damping' },
    ],
    strokes: [],
    zoom: 1,
  };
  const payload = {
    inputs: [
      { id: 'in', label: '客单价 ARPU ($/月)' },
      { id: 'damping', label: '阻尼系数' },
    ],
  };

  assert.equal(isRuleControlDrivenByUpstreamSlider({
    doc: canvas, ruleNode: rule, payload, control: { key: 'arpu', label: '客单价 ARPU ($/月)' }, nodeTitle: titleOf,
  }), true);
  assert.equal(isRuleControlDrivenByUpstreamSlider({
    doc: canvas, ruleNode: rule, payload, control: { key: 'c', label: '阻尼系数 c (N·s/m)' }, nodeTitle: titleOf,
  }), true);
  assert.equal(isRuleControlDrivenByUpstreamSlider({
    doc: canvas, ruleNode: rule, payload, control: { key: 'damping', label: '阻尼项' }, nodeTitle: titleOf,
  }), true);
  assert.equal(isRuleControlDrivenByUpstreamSlider({
    doc: canvas, ruleNode: rule, payload, control: { key: 'mass', label: '质量 m (kg)' }, nodeTitle: titleOf,
  }), false);
});
